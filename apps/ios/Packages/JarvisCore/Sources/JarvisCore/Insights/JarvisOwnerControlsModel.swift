import Foundation
import Observation

/// A voice setting was still being saved when the wait for it ran out.
struct JarvisVoiceSaveStillPending: Error {}

/// A voice change is not saved: it failed, another change is in the way, or the server refused it during the wait.
struct JarvisVoiceChangeNotSaved: Error {}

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
        /// A retry was not sent because the linked finding already carries the thumb.
        case alreadySynced
        /// A retry was not sent because the linked finding is no longer there.
        case missing
        /// The note typed here was begun on an older version of the message's note, which another device has changed
        /// since. Nothing was sent and the typed note is kept; the owner chooses the latest note or replaces it.
        case noteChanged
        /// Nothing was sent: the server gave no revision for the message (an older server, a stripped field), which proves
        /// nothing about what it holds. The draft is kept; a vote is only ever sent under a revision the server read.
        case unverified
        case failed(JarvisInsightsFailure)
    }

    /// What preparing a finding thumb found, before anything is sent. Only `.ready` allows the write.
    public enum FindingThumbPreparation: Equatable, Sendable {
        /// Safe to send, protected as the guard says: the revision of the vote the owner saw, `null` for a finding the
        /// server confirmed unlinked, or nothing for a server independently confirmed to keep no revisions.
        case ready(JarvisLinkedVoteGuard)
        /// Nothing was sent: the linked message changed on another device since the owner saw it, or is gone. Both lists
        /// read again; the next tap is a deliberate choice on what they show.
        case changed
        /// Nothing was sent: the linked message could not be verified (the lookup or list read failed, the server did not
        /// say whether a message is linked, it was ambiguous, or there is no owner session). Nothing changed, so tapping the thumb again tries again.
        case unverified
        /// Nothing was sent and nothing is to be shown: the account changed or the tap was cancelled.
        case cancelled
    }

    /// What a retry of a finding thumb did. Only `.saved` and `.partiallySaved` sent a request.
    public enum FindingThumbRetry: Equatable, Sendable {
        /// The finding and its message both hold the thumb now.
        case saved(JarvisProactiveItem)
        /// The finding holds the thumb, but the backend still could not mirror it onto the message.
        case partiallySaved
        /// The message already carries the thumb, so nothing was sent.
        case alreadySynced
        /// Another device changed the finding or the message since; nothing was sent and the newer state stands.
        case superseded
        /// The finding or the message is no longer there; nothing was sent.
        case missing
        /// The records could not be read, so nothing was sent; the retry stays on offer.
        case failed(JarvisInsightsFailure)
        /// Nothing waits for this finding, or a retry is already running.
        case notPending
    }

    /// A thumb the backend saved but could not mirror onto the finding it came from, with what the finding held right
    /// after the mirror failed. A retry writes the finding again, so it is judged against that.
    public struct UnconfirmedRating: Equatable, Sendable {
        public let up: Bool
        public let note: String?
        public let findingBase: JarvisProactiveLogic.FindingBase

        public init(up: Bool, note: String?, findingBase: JarvisProactiveLogic.FindingBase = .unread) {
            self.up = up
            self.note = note
            self.findingBase = findingBase
        }
    }

    /// A note being typed for a message, with the rating and note the message held when typing began. That base is what
    /// tells a note written for the message apart from one written for a message another device has changed since.
    public struct OutreachDraft: Equatable, Sendable {
        public var text: String
        public let baseNote: String
        public let baseRating: String?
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
    /// Why the owner's last voice choice was not saved (the server refused it, or a newer value was set elsewhere),
    /// shown with the save status until the next edit or read.
    public private(set) var voiceNotice: String?
    /// Raised with every notice, so a call that is waiting can tell that one appeared during its wait.
    @ObservationIgnored private var voiceNoticeCount = 0

    /// In-place saves for the two revision-guarded settings. Reading adopts a value and never writes.
    public let budgetField = JarvisGuardedAutosave<JarvisBudgetCap, String>()
    public let voiceField = JarvisGuardedAutosave<JarvisVoiceValues, String>(
        merge: { JarvisVoiceValues.merged(draft: $0, from: $1, onto: $2) }, asksOnConflict: false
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
    public private(set) var outreachDrafts: [String: OutreachDraft] = [:]
    /// Finding thumbs whose message was not updated (503), with what the finding and message held when the thumb was
    /// given, by finding id. Held here, not in the Proactive page, so an account change clears them with everything else.
    public private(set) var unconfirmedFindingThumbs: [String: JarvisUnconfirmedFindingThumb] = [:]
    /// Outreach messages with a rating save on the way: a second save for the same message waits until it is done.
    public private(set) var ratingInFlight: Set<String> = []
    /// Raised each time a rating the server confirmed also moved a Proactive finding's rating (the message came from
    /// one), so the findings list reads again instead of showing the older rating.
    public private(set) var linkedItemRatingVersion = 0

    @ObservationIgnored private var client: JarvisOwnerControlsClient?
    /// Reads the finding a message was sent as before a retry writes to it again.
    @ObservationIgnored private var proactive: JarvisProactiveClient?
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
    /// The finding thumb being sent, captured before it goes, and the findings with a retry running.
    @ObservationIgnored private var findingThumbAttempts: [String: JarvisUnconfirmedFindingThumb] = [:]
    /// A guarded finding thumb that failed with no confirmed save: tapping the same thumb again is the same decision, sent
    /// with the revision it began with, so a vote made elsewhere since is refused (409) and never written over.
    @ObservationIgnored private var failedFindingThumbs: [String: JarvisUnconfirmedFindingThumb] = [:]
    @ObservationIgnored private var findingThumbRetrying: Set<String> = []
    @ObservationIgnored private var unconfirmedRetrying: Set<String> = []

    public init(
        client: JarvisOwnerControlsClient? = nil,
        proactive: JarvisProactiveClient? = nil,
        briefing: JarvisHomeBriefingStore? = nil,
        now: @escaping @Sendable () -> Date = { Date() }
    ) {
        self.client = client
        self.proactive = proactive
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

    public func bind(
        client: JarvisOwnerControlsClient?, proactive: JarvisProactiveClient? = nil,
        onFailure: (@MainActor (Error) -> Void)? = nil
    ) {
        self.client = client
        self.proactive = proactive
        self.onFailure = onFailure ?? self.onFailure
        homeBriefing.bind(client: client?.homeBriefing, onFailure: onFailure)
    }

    /// Sign-out or a new session: nothing from the last owner is kept.
    public func resetSession() {
        generation += 1
        watches = .init(); spending = .init(); summary = .init(); inbox = .init(); limits = .init()
        reminders = .init(); outreach = .init(); piBudget = .init(); voice = .init(); voiceNotice = nil
        budgetField.reset(); voiceField.reset(); homeBriefing.reset()
        writing = false; reminderMessage = [:]; ratingFailure = nil; unconfirmedRatings = [:]
        ratingInFlight = []; outreachConfirmed = [:]; outreachVersion = 0; linkedItemRatingVersion = 0
        outreachReloadQueued = false; outreachDrafts = [:]; lastGoodReadBegan = -1; unconfirmedVersion = [:]
        unconfirmedFindingThumbs = [:]; findingThumbAttempts = [:]; failedFindingThumbs = [:]; findingThumbRetrying = []; unconfirmedRetrying = []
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
            if !held.isEmpty, draft.text.trimmingCharacters(in: .whitespacesAndNewlines) == held { outreachDrafts[id] = nil }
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
        voiceNotice = nil
        await run(\.voice, accepting: { next in
            guard field.writeCount == ticket, !field.isSaving else { return false }
            let values = JarvisVoiceValues(next)
            if let draft = field.draft, let saved = field.saved?.value,
               !draft.superseded(by: values, since: saved).isEmpty {
                self.noticeVoice(VoiceModelCopy.changedElsewhere)
            }
            field.adopt(.init(value: values, revision: next.revision))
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

    // MARK: Voice (model and each model's settings are shared with Windows; noise reduction stays on this iPhone)

    /// Returns once no voice change is waiting to be saved. A Voice start waits for it before reading the setting,
    /// so a call never starts with the value Dan was replacing: it throws when a change stays unsaved, when the server
    /// refused one during this wait, or after `limit`, so a stalled save does not hold the tap.
    public func finishVoiceSave(within limit: Duration = .seconds(8)) async throws {
        let wasPending = !voiceField.isSettled
        let noticesBefore = voiceNoticeCount
        let deadline = ContinuousClock.now.advanced(by: limit)
        while !voiceField.isSettled {
            guard ContinuousClock.now < deadline else { throw JarvisVoiceSaveStillPending() }
            try await Task.sleep(for: .milliseconds(50))
        }
        guard !voiceField.isUnsaved, !(wasPending && voiceNoticeCount != noticesBefore) else {
            throw JarvisVoiceChangeNotSaved()
        }
    }

    private func noticeVoice(_ message: String) {
        voiceNotice = message
        voiceNoticeCount += 1
    }

    /// Changes the displayed voice form. Dropdowns and switches save at once, the slider when it is released.
    /// `field` is the setting the owner picked. It is sent even when the shown value stays the same: that shares it
    /// with Windows, and from a screen that is behind the server it says the value changed.
    public func editVoice(
        choosing field: JarvisVoiceField? = nil, timing: JarvisAutosaveTiming = .now,
        _ mutation: (inout JarvisVoiceValues) -> Void
    ) {
        guard var values = voiceField.displayed else { return }
        voiceNotice = nil
        mutation(&values)
        // A form being edited is not a server read: its own save sharing a value is not another device's choice.
        values.unshared = []
        values.speed = JarvisVoiceValues.quantized(values.speed)
        if let field { values.chosen.insert(field) }
        voiceField.edit(values, timing: timing)
    }

    /// A stale save is sent again at most this many times while it still has something to say.
    private static let staleVoiceResends = 2

    private func writeVoice(_ values: JarvisVoiceValues, _ revision: String) async throws -> JarvisGuardedWrite<JarvisVoiceValues, String> {
        guard let client else { throw JarvisClientError.invalidBaseURL }
        let started = generation
        guard var base = voiceField.saved?.value else { throw JarvisClientError.invalidBaseURL }
        var sending = values
        var patch = sending.patch(against: base)
        guard !patch.isEmpty else { return .saved(.init(value: base.marking([]), revision: revision)) }
        var expected = revision
        var resends = 0
        var dropped = false
        // What refused attempts showed as set elsewhere, kept across resends for a choice waiting behind this save.
        var elsewhere: Set<JarvisVoiceField> = []
        while true {
            let result = try await client.updateVoiceSettings(
                patch, expectedRevision: expected, version4: voice.value?.live != nil
            )
            guard started == generation else { throw CancellationError() }
            switch result {
            case .saved(let next):
                applyVoice(next)
                let saved = JarvisVoiceValues(next).marking(elsewhere)
                // A choice made while this was in flight does not replace a newer value from elsewhere either.
                if dropped || voiceField.draft?.superseded(by: saved, since: values).isEmpty == false {
                    noticeVoice(VoiceModelCopy.changedElsewhere)
                }
                return .saved(.init(value: saved, revision: next.revision))
            case .conflict(let current):
                let latest: JarvisVoiceSettings
                if let current { latest = current } else { latest = try await client.voiceSettings() }
                guard started == generation else { throw CancellationError() }
                applyVoice(latest)
                // The revision is one hash over every setting of both devices, so a stale save is often Windows saving
                // something else: this edit is then sent again. A setting that was set elsewhere keeps the newer value
                // and is never written over; the owner is told.
                let newer = JarvisVoiceValues(latest)
                elsewhere.formUnion(newer.settingsSet(since: base))
                dropped = dropped || !sending.superseded(by: newer, since: base).isEmpty
                sending = JarvisVoiceValues.merged(draft: sending, from: base, onto: newer)
                base = newer
                expected = latest.revision
                patch = sending.patch(against: base)
                if patch.isEmpty {
                    let answer = newer.marking(elsewhere)
                    let lost = dropped || voiceField.draft?.superseded(by: answer, since: values).isEmpty == false
                    if lost { noticeVoice(VoiceModelCopy.changedElsewhere) }
                    let snapshot = JarvisGuardedSnapshot(value: answer, revision: latest.revision)
                    // Nothing was written here, so a dropped choice is never followed by "Saved".
                    return lost ? .unchanged(snapshot) : .saved(snapshot)
                }
                guard resends < Self.staleVoiceResends else { throw JarvisClientError.httpStatus(409) }
                resends += 1
            case .unavailable(let message, let current):
                // Nothing was saved. What the server holds now replaces the draft, so the form shows the model that
                // calls will really use, and the owner is told why in place of a "Saved" line.
                let latest: JarvisVoiceSettings?
                if let current { latest = current } else { latest = try? await client.voiceSettings() }
                guard started == generation else { throw CancellationError() }
                guard let latest else { throw JarvisInsightsError.invalidResponse }
                applyVoice(latest)
                noticeVoice(message.isEmpty ? VoiceModelCopy.liveUnavailable : message)
                let newer = JarvisVoiceValues(latest)
                elsewhere.formUnion(newer.settingsSet(since: base))
                return .unchanged(.init(value: newer.marking(elsewhere), revision: latest.revision))
            }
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
        outreachDrafts[record.id]?.text ?? record.ratingNote ?? ""
    }

    /// Whether the owner has typed in this message's note box since it was last saved.
    public func hasOutreachDraft(_ id: String) -> Bool { outreachDrafts[id] != nil }

    /// Keeps a typed note. The first edit records the rating and note `record` shows, so a later change made on another
    /// device is told apart from this note's own starting point.
    public func setOutreachNote(_ text: String, for record: JarvisOutreachRecord) {
        if var draft = outreachDrafts[record.id] {
            draft.text = text
            outreachDrafts[record.id] = draft
        } else {
            outreachDrafts[record.id] = OutreachDraft(
                text: text, baseNote: Self.trimmed(record.ratingNote), baseRating: record.rating
            )
        }
    }

    public func discardOutreachNote(for id: String) { outreachDrafts[id] = nil }

    /// Whether the typed note differs from the message's note, which another device has changed since typing began (a
    /// different note, or a different rating when the message had one). Such a note must not be saved over it unnoticed.
    public func outreachNoteChangedElsewhere(_ record: JarvisOutreachRecord) -> Bool {
        guard let draft = outreachDrafts[record.id] else { return false }
        return Self.isChangedElsewhere(draft, latestOutreach(record))
    }

    /// One tap on Useful or Not useful, or on Save note. What is sent for the note:
    /// - a typed note that differs from the saved one is sent, unless the saved note was changed elsewhere since typing
    ///   began: then nothing is sent (`.noteChanged`) and the typed note stays until the owner picks the latest note or
    ///   passes `replacingChangedNote`, which sends the typed one on purpose;
    /// - with no typed note (or one equal to the saved note), the saved note is sent again for the rating the message
    ///   already has, never cleared by a tap, and no note for the opposite rating, so a note is never carried over a switch.
    /// The draft is dropped once the server holds that note (a confirmed save, or a save whose linked mirror failed: the
    /// message's own note is saved then). A note typed or changed while the save ran is kept on the new state, and every
    /// other outcome keeps the draft.
    /// What the server holds is read fresh before every tap, never taken from the list on the phone (which may be stale or
    /// missing): a read that fails sends nothing, keeps the draft and says so (`ratingFailure` is clear, so the row shows
    /// `Not sent`); a message that is gone is `.missing`. A tap with no typed note that the list showed differently from
    /// the server, and that would drop a note the server holds (the opposite rating over a rated message, or a rating over
    /// a note another device wrote), sends nothing and reloads the list (`.noteChanged`): the owner then sees the newer
    /// rating and note and decides with the next tap. The same rating again sends the server's note back unchanged.
    /// A tap applies to the vote the list displayed: when the message's revision read now differs from the displayed one
    /// (another device voted, with or without a note), nothing is sent and the list reloads, `.noteChanged`, whatever was
    /// typed. A later revision never authorizes a different vote, and the write carries the displayed revision so one that
    /// lands between the read and the write is refused by the server (409). A message read now with no revision (an older
    /// server, a stripped field) is never taken for an older server's: nothing is sent, the draft stays and the list
    /// reloads (`.unverified`). A displayed row without a revision next to a read with one is judged by its rating and
    /// note, which the revision is made of.
    @discardableResult
    public func rateOutreachWithDraft(
        _ record: JarvisOutreachRecord, up: Bool, replacingChangedNote: Bool = false
    ) async -> WriteOutcome {
        guard let client else { return .unavailable }
        guard !ratingInFlight.contains(record.id), !unconfirmedRetrying.contains(record.id) else { return .conflict }
        let started = generation
        unconfirmedRetrying.insert(record.id)
        defer { if started == generation { unconfirmedRetrying.remove(record.id) } }
        ratingFailure = nil
        let verdict = up ? "up" : "down"
        let shown = latestOutreach(record)
        let fresh: [JarvisOutreachRecord]
        do {
            fresh = try await client.outreach()
        } catch {
            guard started == generation else { return .unavailable }
            onFailure?(error)
            return .failed(JarvisInsightsFailure(error))
        }
        guard started == generation else { return .unavailable }
        guard let latest = fresh.first(where: { $0.id == record.id }) else {
            await loadOutreach()
            return .missing
        }
        guard let latestRevision = latest.revision else {
            await loadOutreach()
            return .unverified
        }
        let changedSinceShown = latest.rating != shown.rating || Self.trimmed(latest.ratingNote) != Self.trimmed(shown.ratingNote)
        // The tap applies to the vote the owner saw. A vote that moved since, even one with no note, is shown instead of
        // overwritten, and the revision read now never authorizes a different vote than the one the list displayed.
        let movedSinceShown = shown.revision.map { $0 != latestRevision } ?? changedSinceShown
        if movedSinceShown {
            await loadOutreach()
            if latest.itemId != nil { linkedItemRatingVersion += 1 }
            return .noteChanged
        }
        let held = Self.trimmed(latest.ratingNote)
        let typed = outreachDrafts[record.id]?.text
        let sent: String
        if let draft = outreachDrafts[record.id], Self.trimmed(draft.text) != held {
            if Self.isChangedElsewhere(draft, latest), !replacingChangedNote {
                // The list shows the newer note next to the draft, so the owner can pick one.
                await loadOutreach()
                return .noteChanged
            }
            sent = Self.trimmed(draft.text)
        } else {
            sent = latest.rating == verdict ? held : ""
            if changedSinceShown, !held.isEmpty, sent != held {
                // The phone showed another rating or note: this tap would drop one it never showed. Show the newer state.
                await loadOutreach()
                return .noteChanged
            }
        }
        // Saving over a thumb whose mirror failed writes the finding again, exactly like its retry, so it is judged the same
        // way. A finding that already has the thumb, or is gone, has nothing to protect, so the note is sent.
        var carriedBase: JarvisProactiveLogic.FindingBase?
        if let pending = unconfirmedRatings[record.id], pending.up == up, latest.itemId != nil,
           Self.matches(latest, pending) {
            switch await checkLinkedFinding(for: latest, pending: pending) {
            case .failed(let outcome): return outcome
            case .settled(.superseded): return await settleUnsent(record.id, pending: pending, outcome: .superseded)
            case .settled: break
            case .replay(let base): carriedBase = base
            }
        }
        let outcome = await sendOutreachRating(
            latest, up: up, note: sent.isEmpty ? nil : sent, carryingBase: carriedBase,
            expectedRevision: shown.revision ?? latestRevision
        )
        if outcome == .saved || outcome == .partiallySaved { settleDraft(record.id, sentText: typed, rating: verdict, note: sent) }
        return outcome
    }

    private func latestOutreach(_ record: JarvisOutreachRecord) -> JarvisOutreachRecord {
        outreach.value?.first { $0.id == record.id } ?? record
    }

    private static func trimmed(_ note: String?) -> String { note?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "" }

    private static func isChangedElsewhere(_ draft: OutreachDraft, _ record: JarvisOutreachRecord) -> Bool {
        let held = trimmed(record.ratingNote)
        guard trimmed(draft.text) != held else { return false }
        if draft.baseNote != held { return true }
        if let baseRating = draft.baseRating, baseRating != record.rating { return true }
        return false
    }

    /// After a save the server holds `note` for `rating`. A draft that is exactly what was sent is done and dropped; one
    /// typed or changed since is kept and now starts from what was saved, so the save does not make it look stale.
    private func settleDraft(_ id: String, sentText: String?, rating: String, note: String) {
        guard let draft = outreachDrafts[id] else { return }
        if draft.text == sentText { outreachDrafts[id] = nil; return }
        outreachDrafts[id] = OutreachDraft(text: draft.text, baseNote: note, baseRating: rating)
    }

    /// Drops a draft that says what a thumb already holds, however it is spelled around the edges, and otherwise keeps
    /// it starting from what that thumb holds.
    private func settleDraft(_ id: String, matching pending: UnconfirmedRating) {
        guard let draft = outreachDrafts[id] else { return }
        if Self.trimmed(draft.text) == (pending.note ?? "") { outreachDrafts[id] = nil; return }
        outreachDrafts[id] = OutreachDraft(
            text: draft.text, baseNote: pending.note ?? "", baseRating: pending.up ? "up" : "down"
        )
    }

    /// Saves the rating with its note. `.saved` means the server returned the same message with the rating sent; then
    /// the list shows that message at once and reads again. Any other answer is `.failed` and changes nothing on screen.
    /// A thumb saved earlier but not yet mirrored stays on offer when this save fails, because the failure says nothing
    /// about it.
    @discardableResult
    public func rateOutreach(_ record: JarvisOutreachRecord, up: Bool, note: String?) async -> WriteOutcome {
        guard let revision = record.revision else { return .unverified }
        return await sendOutreachRating(record, up: up, note: note, carryingBase: nil, expectedRevision: revision)
    }

    /// `carryingBase` is the finding's thumb a retry has just checked; a save that fails to mirror again keeps it instead
    /// of reading the finding anew. Without one, a message that has a finding reads it before the write (one extra read,
    /// none for a message with no finding).
    /// `expectedRevision` is the message's revision as the server last gave it; every write carries one, none is ever sent
    /// without. The same intent is sent again with the server's current one on every retry; a 409 means the vote changed
    /// elsewhere, so nothing was saved, both lists are read again and the owner decides (`.noteChanged`, the draft is
    /// untouched).
    private func sendOutreachRating(
        _ record: JarvisOutreachRecord, up: Bool, note: String?, carryingBase: JarvisProactiveLogic.FindingBase?,
        expectedRevision: String
    ) async -> WriteOutcome {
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
        // The backend mirrors this rating onto the finding with an unconditional write. What the finding holds is read
        // before that write: read after a failure it could already contain a thumb given elsewhere in between, and a
        // retry would then write over it. A retry brings the state it has just verified instead.
        var findingBeforeWrite = carryingBase
        if findingBeforeWrite == nil, record.itemId != nil {
            findingBeforeWrite = await findingBase(of: record)
            guard started == generation else { return .unavailable }
        }
        do {
            let updated = try await client.rateOutreach(id: record.id, up: up, note: note, expectedRevision: expectedRevision)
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
            let current = outreach.value?.first { $0.id == record.id } ?? record
            let shown = current.rated(up: up, note: (sent?.isEmpty ?? true) ? nil : sent)
            outreachConfirmed[record.id] = (shown, outreachVersion)
            if var items = outreach.value, let index = items.firstIndex(where: { $0.id == record.id }) {
                items[index] = shown
                outreach.value = items
            }
            if record.itemId != nil { linkedItemRatingVersion += 1 }
            // The finding as it was read before the write is the state this thumb could not be mirrored onto.
            let base = findingBeforeWrite ?? .unread
            if started == generation, unconfirmedRatings[record.id] != nil {
                unconfirmedRatings[record.id] = UnconfirmedRating(
                    up: up, note: (sent?.isEmpty ?? true) ? nil : sent, findingBase: base
                )
            }
            await loadOutreach()
            return .partiallySaved
        } catch JarvisInsightsError.outreachRatingChanged {
            guard started == generation else { return .unavailable }
            if unconfirmedRatings[record.id] == nil { unconfirmedRatings[record.id] = earlier }
            // Nothing was written. The newer vote and the finding behind it are shown; the owner chooses with the next tap.
            if record.itemId != nil { linkedItemRatingVersion += 1 }
            await loadOutreach()
            return .noteChanged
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

    /// Sends the unconfirmed thumb and note again, unchanged, but only after reading the message and, when it came from a
    /// finding, the finding, and finding both as they were when the mirror failed: the message with that thumb and note,
    /// the finding with the thumb it held then (`linkedFindingDecision`). A newer state on either wins and nothing is
    /// sent; a finding that already has the thumb, or is gone, needs no send. A read that fails sends nothing and keeps
    /// the retry on offer. A message with no finding is checked against the message alone.
    @discardableResult
    public func retryUnconfirmedRating(id: String) async -> WriteOutcome {
        guard let client else { return .unavailable }
        guard let pending = unconfirmedRatings[id] else { return .unchanged }
        guard !ratingInFlight.contains(id), !unconfirmedRetrying.contains(id) else { return .conflict }
        let started = generation
        unconfirmedRetrying.insert(id)
        defer { if started == generation { unconfirmedRetrying.remove(id) } }
        ratingFailure = nil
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
            if let draft = outreachDrafts[id], Self.trimmed(draft.text) == (pending.note ?? "") { outreachDrafts[id] = nil }
            // The newer message state may have moved its finding too: both lists read again.
            if fresh.first(where: { $0.id == id })?.itemId != nil { linkedItemRatingVersion += 1 }
            await loadOutreach()
            return .superseded
        }
        guard let revision = current.revision else { return await revisionLost(id, item: current) }
        let base: JarvisProactiveLogic.FindingBase
        switch await checkLinkedFinding(for: current, pending: pending) {
        case .failed(let outcome): return outcome
        case .settled(let outcome): return await settleUnsent(id, pending: pending, outcome: outcome)
        case .replay(let verified): base = verified
        }
        let outcome = await sendOutreachRating(
            current, up: pending.up, note: pending.note, carryingBase: base, expectedRevision: revision
        )
        if case .failed = outcome, started == generation, unconfirmedRatings[id] == nil { unconfirmedRatings[id] = pending }
        if outcome == .saved || outcome == .partiallySaved { settleDraft(id, matching: pending) }
        return outcome
    }

    /// A retry meets a server that gives no revision (an older server, or a lost field). A missing revision proves
    /// nothing, so it is never downgraded to an unconditional write: nothing is sent, the draft stays, the retry goes and
    /// both lists are read again, so the owner sees what the server holds and chooses with the next tap.
    private func revisionLost(_ id: String, item: JarvisOutreachRecord) async -> WriteOutcome {
        unconfirmedRatings[id] = nil
        unconfirmedVersion[id] = nil
        if item.itemId != nil { linkedItemRatingVersion += 1 }
        await loadOutreach()
        return .noteChanged
    }

    private enum LinkedFindingCheck {
        /// Writing the finding again is safe; the finding held this thumb when it was read.
        case replay(JarvisProactiveLogic.FindingBase)
        /// Nothing is to be sent: `.alreadySynced`, `.superseded` or `.missing`.
        case settled(WriteOutcome)
        /// The finding could not be read; nothing is sent and the retry stays on offer.
        case failed(WriteOutcome)
    }

    /// Reads the finding behind a message and decides whether its mirror may be written again. A message with no finding
    /// has none to overwrite. An id the backend cannot address has no finding either, and its mirror would be skipped.
    private func checkLinkedFinding(for record: JarvisOutreachRecord, pending: UnconfirmedRating) async -> LinkedFindingCheck {
        guard let itemID = record.itemId else { return .replay(pending.findingBase) }
        guard let proactive else { return .failed(.failed(.notConfigured)) }
        let started = generation
        let finding: JarvisProactiveItem?
        do {
            finding = try await Self.readFinding(itemID, using: proactive)
        } catch {
            guard started == generation else { return .failed(.unavailable) }
            onFailure?(error)
            return .failed(.failed(JarvisInsightsFailure(error)))
        }
        guard started == generation else { return .failed(.unavailable) }
        switch JarvisProactiveLogic.linkedFindingDecision(up: pending.up, base: pending.findingBase, finding: finding) {
        case .replay: return .replay(.held(finding?.feedback))
        case .alreadySynced: return .settled(.alreadySynced)
        case .superseded: return .settled(.superseded)
        case .missing: return .settled(.missing)
        }
    }

    /// The thumb the finding holds right now, or `.unread` when it cannot be read.
    private func findingBase(of record: JarvisOutreachRecord) async -> JarvisProactiveLogic.FindingBase {
        guard let itemID = record.itemId, let proactive,
              let finding = try? await Self.readFinding(itemID, using: proactive) else { return .unread }
        return .held(finding.feedback)
    }

    private static func readFinding(_ id: String, using proactive: JarvisProactiveClient) async throws -> JarvisProactiveItem? {
        guard UUID(uuidString: id) != nil else { return nil }
        do { return try await proactive.item(id: id) } catch JarvisClientError.httpStatus(404) { return nil }
    }

    /// A retry (or a save over the same thumb) that sent nothing because the finding is as good as or newer than the
    /// message. The message keeps what it holds, the retry goes, and the findings list reads again. A draft that says
    /// what the message holds is done; one that says more stays.
    private func settleUnsent(_ id: String, pending: UnconfirmedRating, outcome: WriteOutcome) async -> WriteOutcome {
        unconfirmedRatings[id] = nil
        unconfirmedVersion[id] = nil
        if outcome == .alreadySynced {
            settleDraft(id, matching: pending)
        } else if let draft = outreachDrafts[id], Self.trimmed(draft.text) == (pending.note ?? "") {
            outreachDrafts[id] = nil
        }
        linkedItemRatingVersion += 1
        await loadOutreach()
        return outcome
    }

    // MARK: Finding thumbs (the finding's own thumb also rates the message it was sent as)

    /// Prepares the thumb about to be sent and says whether it may be. A thumb also writes the vote of the message the
    /// finding was sent as, and the server orders that write by the newest linked message, so nothing is sent unless the
    /// state of that vote is known. The list of messages cannot prove it (newest 50 of 90 days, so a missing message is
    /// never "unlinked"); the exact single-item read of the finding does, through `outreachRevision`:
    /// - a revision: linked. The revision the owner's list displayed for that message authorizes the write, so a vote made
    ///   elsewhere since is refused (`.changed`, both lists read again) and a later revision never authorizes a different
    ///   vote. With no message displayed (also one older than the list reaches) the revision just read is used;
    /// - `null`: confirmed unlinked, sent as a literal `null` so the server refuses the write if a message was linked in
    ///   between (and the owner having seen one that is gone now is `.changed`);
    /// - missing, malformed or flagged unavailable: unknown, never unlinked and never read as a legacy server (not from the
    ///   omission, a missing list route or a list without revisions): .unverified;

    /// - a failed lookup or list read, an ambiguous newest message or a missing owner session is `.unverified`; an account
    ///   change or cancellation is `.cancelled`. None of them sends or changes anything.
    /// The same thumb tapped again after a failed or rolled-back save keeps the protection it began with. Also forgets any
    /// earlier unconfirmed thumb for this finding: a new tap is a new decision. Call it before `apply` and send only on
    /// `.ready`; settle it with the functions below.
    public func beginFindingThumb(
        itemID: String, up: Bool, using proactive: JarvisProactiveClient
    ) async -> FindingThumbPreparation {
        unconfirmedFindingThumbs[itemID] = nil
        if let failed = failedFindingThumbs.removeValue(forKey: itemID), failed.up == up, failed.guarded {
            findingThumbAttempts[itemID] = failed
            return .ready(failed.linkedVote)
        }
        findingThumbAttempts[itemID] = nil
        guard let client else { return .unverified }
        let started = generation
        let link: JarvisFindingLink
        do {
            link = try await proactive.itemWithLink(id: itemID).link
        } catch {
            guard started == generation, !Task.isCancelled, !Self.isCancellation(error) else { return .cancelled }
            onFailure?(error)
            return .unverified
        }
        guard started == generation, !Task.isCancelled else { return .cancelled }
        let key = itemID.lowercased()
        let displayed = (outreach.value ?? []).filter { $0.itemId?.lowercased() == key }
        let shownIndex = JarvisProactiveLogic.newestIndex(createdAt: displayed.map(\.createdAt))
        let rating = up ? "up" : "down"

        switch link {
        case .unlinked:
            // A message the owner saw that the finding no longer reports is a change, not an unlinked finding.
            if !displayed.isEmpty { return await findingThumbChanged(itemID) }
            findingThumbAttempts[itemID] = JarvisUnconfirmedFindingThumb(up: up, linked: [], absent: true)
            return .ready(.absent)

        case .linked(let current):
            guard let shownIndex, let shownRevision = displayed[shownIndex].revision else {
                if let shownIndex {
                    // The owner saw this message without a revision: it is compared by what it said, from a fresh read.
                    guard let rows = await findingThumbRows(client, started) else { return unverifiedUnlessCancelled(started) }
                    let linked = rows.filter { $0.itemId?.lowercased() == key }
                    guard let freshIndex = JarvisProactiveLogic.newestIndex(createdAt: linked.map(\.createdAt)),
                          linked[freshIndex].revision == current else { return .unverified }
                    let shown = displayed[shownIndex], fresh = linked[freshIndex]
                    if shown.id != fresh.id || shown.rating != fresh.rating
                        || Self.trimmed(shown.ratingNote) != Self.trimmed(fresh.ratingNote) {
                        return await findingThumbChanged(itemID)
                    }
                    findingThumbAttempts[itemID] = JarvisUnconfirmedFindingThumb(up: up, linked: linked, displayedRevision: current)
                    return .ready(.revision(current))
                }
                // Several displayed messages tie for newest, so which one the owner saw is not guessed: the server's pick must
                // be one of them. Nothing displayed (also older than the list): the vote just read is what the write is held to.
                if !displayed.isEmpty, !displayed.contains(where: { $0.revision == current }) { return await findingThumbChanged(itemID) }
                findingThumbAttempts[itemID] = JarvisUnconfirmedFindingThumb(
                    up: up, linked: displayed.isEmpty ? nil : displayed, displayedRevision: current
                )
                return .ready(.revision(current))
            }
            if shownRevision != current {
                // A vote that already is the rating asked for is not overwritten, so the server accepts it.
                guard let rows = await findingThumbRows(client, started) else { return unverifiedUnlessCancelled(started) }
                let linked = rows.filter { $0.itemId?.lowercased() == key }
                guard let freshIndex = JarvisProactiveLogic.newestIndex(createdAt: linked.map(\.createdAt)),
                      linked[freshIndex].rating == rating else { return await findingThumbChanged(itemID) }
                findingThumbAttempts[itemID] = JarvisUnconfirmedFindingThumb(up: up, linked: linked, displayedRevision: shownRevision)
                return .ready(.revision(shownRevision))
            }
            findingThumbAttempts[itemID] = JarvisUnconfirmedFindingThumb(up: up, linked: displayed, displayedRevision: shownRevision)
            return .ready(.revision(shownRevision))

        case .unknown:
            // Never unlinked, and never a legacy server inferred from an omission or a missing route.
            return .unverified
        }
    }

    /// The outreach list for a comparison, or nil after reporting a failure (cancellation is told apart by the caller).
    private func findingThumbRows(_ client: JarvisOwnerControlsClient, _ started: Int) async -> [JarvisOutreachRecord]? {
        do {
            let rows = try await client.outreach()
            return started == generation && !Task.isCancelled ? rows : nil
        } catch {
            if started == generation, !Task.isCancelled, !Self.isCancellation(error) { onFailure?(error) }
            return nil
        }
    }
    private func unverifiedUnlessCancelled(_ started: Int) -> FindingThumbPreparation {
        started == generation && !Task.isCancelled ? .unverified : .cancelled
    }

    private func findingThumbChanged(_ itemID: String) async -> FindingThumbPreparation {
        let started = generation
        await findingThumbRefused(itemID: itemID)
        return started == generation ? .changed : .cancelled
    }

    private static func isCancellation(_ error: Error) -> Bool {
        error is CancellationError || (error as? URLError)?.code == .cancelled
    }

    /// The thumb was saved on the finding and its message: nothing waits for a retry.
    public func endFindingThumb(itemID: String) {
        findingThumbAttempts[itemID] = nil
        failedFindingThumbs[itemID] = nil
    }

    /// The thumb failed with no confirmed save (503 `feedback_write_unavailable`, or the request never got an answer). A
    /// thumb that carried a revision is kept: the same thumb tapped again is sent with it, never as a fresh decision.
    public func failFindingThumb(itemID: String) {
        guard let attempt = findingThumbAttempts.removeValue(forKey: itemID) else { return }
        failedFindingThumbs[itemID] = attempt.guarded ? attempt : nil
    }

    /// The revision of the message the thumb in `beginFindingThumb` is about to rate, read before the write; send it with the
    /// request. Nil when the server gives none or the finding has no single message.
    public func expectedRevision(forFindingThumb itemID: String) -> String? { findingThumbAttempts[itemID]?.expectedRevision }

    /// The thumb was refused because the message was changed on another device. Nothing was saved; both lists read again.
    public func findingThumbRefused(itemID: String) async {
        findingThumbAttempts[itemID] = nil
        failedFindingThumbs[itemID] = nil
        unconfirmedFindingThumbs[itemID] = nil
        linkedItemRatingVersion += 1
        await loadOutreach()
    }

    /// The backend saved the finding's thumb but could not mirror it onto the message (503): offer the retry, judged
    /// against the baseline captured before the write.
    public func holdUnconfirmedFindingThumb(itemID: String) {
        guard let attempt = findingThumbAttempts.removeValue(forKey: itemID) else { return }
        unconfirmedFindingThumbs[itemID] = attempt
    }

    /// Whether a retry waits for this finding and thumb.
    public func hasUnconfirmedFindingThumb(itemID: String, up: Bool) -> Bool {
        unconfirmedFindingThumbs[itemID]?.up == up
    }

    /// Sends the unconfirmed finding thumb again, one tap, but only after reading both records fresh and finding them as
    /// they were when the thumb was given. If the finding or message was changed elsewhere since, is gone, or already
    /// carries the thumb, nothing is sent. A read that fails sends nothing and keeps the retry on offer.
    public func retryFindingThumb(itemID: String, using proactive: JarvisProactiveClient) async -> FindingThumbRetry {
        guard let pending = unconfirmedFindingThumbs[itemID], !findingThumbRetrying.contains(itemID) else { return .notPending }
        guard let client else { return .failed(.notConfigured) }
        let started = generation
        findingThumbRetrying.insert(itemID)
        defer { if started == generation { findingThumbRetrying.remove(itemID) } }
        let finding: JarvisProactiveItem?
        let linked: [JarvisOutreachRecord]
        do {
            async let item = proactive.item(id: itemID)
            async let records = client.outreach()
            do { finding = try await item } catch JarvisClientError.httpStatus(404) { finding = nil }
            linked = try await records.filter { $0.itemId?.lowercased() == itemID.lowercased() }
        } catch {
            guard started == generation else { return .notPending }
            onFailure?(error)
            return .failed(JarvisInsightsFailure(error))
        }
        guard started == generation else { return .notPending }
        let decision = JarvisProactiveLogic.linkedThumbDecision(pending: pending, finding: finding, linked: linked)
        switch decision {
        case .superseded, .alreadySynced, .missing:
            unconfirmedFindingThumbs[itemID] = nil
            await loadOutreach()
            switch decision {
            case .alreadySynced: return .alreadySynced
            case .missing: return .missing
            default: return .superseded
            }
        case .replay:
            // The retry was judged against the baseline from before the first write and has just been checked against a
            // fresh read, so that read is what the next retry is judged against: a change made in between is not absorbed.
            let attempt = pending.settingLinked(linked)
            if pending.guarded, attempt.linkedVote == .unguarded || (pending.absent && !linked.isEmpty) {
                // Began under a revision (or as unlinked, and a message is linked now), so it is never sent without one
                // and never over a vote that appeared: nothing is written, both lists are read again.
                await findingThumbRefused(itemID: itemID)
                return .superseded
            }
            findingThumbAttempts[itemID] = attempt
            do {
                let updated = try await proactive.apply(
                    pending.up ? .useful : .wrong, to: itemID, linkedVote: attempt.linkedVote
                )
                guard started == generation else { return .notPending }
                unconfirmedFindingThumbs[itemID] = nil
                findingThumbAttempts[itemID] = nil
                linkedItemRatingVersion += 1
                await loadOutreach()
                return .saved(updated)
            } catch JarvisInsightsError.linkedFeedbackUnavailable {
                guard started == generation else { return .notPending }
                holdUnconfirmedFindingThumb(itemID: itemID)
                await loadOutreach()
                return .partiallySaved
            } catch JarvisInsightsError.outreachRatingChanged {
                guard started == generation else { return .notPending }
                await findingThumbRefused(itemID: itemID)
                return .superseded
            } catch {
                guard started == generation else { return .notPending }
                findingThumbAttempts[itemID] = nil
                onFailure?(error)
                return .failed(JarvisInsightsFailure(error))
            }
        }
    }

    private static func matches(_ record: JarvisOutreachRecord, _ pending: UnconfirmedRating) -> Bool {
        let note = record.ratingNote?.trimmingCharacters(in: .whitespacesAndNewlines)
        return record.rating == (pending.up ? "up" : "down") && (note?.isEmpty == true ? nil : note) == pending.note
    }
}

import Foundation
import Observation

/// Which events a change to a repeating event reaches.
public enum JarvisCalendarApplyScope: String, CaseIterable, Identifiable, Sendable, Codable {
    case event, following, all

    public var id: String { rawValue }
    public var title: String {
        switch self {
        case .event: "This event"
        case .following: "This and later"
        case .all: "All"
        }
    }
}

/// Moves and lengths on the clock face of a calendar: "the same time, one day later" holds across a clock change,
/// which a number of seconds does not.
public enum JarvisCalendarWallClock {
    /// The whole days and the remaining minutes between two instants.
    public static func delta(from first: Date, to second: Date, calendar: Calendar) -> DateComponents {
        calendar.dateComponents([.day, .minute], from: first, to: second)
    }

    public static func shifted(_ date: Date, by delta: DateComponents, calendar: Calendar) -> Date {
        calendar.date(byAdding: delta, to: date) ?? date
    }
}

/// The fields of one event while it is being edited.
public struct CalendarEventDraft: Identifiable, Equatable, Sendable, Codable {
    public static let defaultMinutes = 60

    public var id: String
    public var version: String?
    public var isNew: Bool
    public var recurringEventId: String?
    public var recurrence: [String]?
    public var timeZone: String?
    public var title: String
    public var start: Date
    public var end: Date
    public var allDay: Bool
    public var location: String
    public var description: String
    public var calendarId: String?
    public var busy: Bool
    public var reminders: JarvisCalendarReminders
    public var noteId: String?
    /// "Add to work calendar" (#2443). Nil when the server did not say (no work mirror set up, or an event that can
    /// never be mirrored): the switch is then not shown and nothing is sent.
    public var workMirror: Bool?
    public var canDelete: Bool?
    public var hasVersion: Bool { version?.isEmpty == false }

    public init(_ event: JarvisTodayCalendarEntry) {
        id = event.id
        version = event.etag
        isNew = false
        recurringEventId = event.recurringEventId
        recurrence = event.recurrence
        timeZone = event.timeZone
        title = event.title
        start = event.start
        end = event.end
        allDay = event.allDay == true
        location = event.location ?? ""
        description = event.description ?? ""
        calendarId = event.calendarId
        busy = event.transparency != "free"
        reminders = event.reminders ?? JarvisCalendarReminders()
        noteId = event.noteId
        workMirror = event.workMirror
        canDelete = event.canDelete
    }

    public init(start: Date) {
        id = Self.newIdentifier()
        version = nil
        isNew = true
        recurringEventId = nil
        recurrence = nil
        timeZone = nil
        title = ""
        self.start = start
        end = start.addingTimeInterval(TimeInterval(Self.defaultMinutes * 60))
        allDay = false
        location = ""
        description = ""
        calendarId = nil
        busy = true
        reminders = JarvisCalendarReminders()
        noteId = nil
        workMirror = nil
    }

    public static func newIdentifier() -> String {
        UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
    }

    /// Why this draft cannot be sent, in words for the owner; nil when it can.
    public func problem(calendar: Calendar, repeatRule: JarvisCalendarRecurrenceDraft?) -> String? {
        if title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return "Add a title first." }
        let validRange = allDay ? calendar.startOfDay(for: start) < calendar.startOfDay(for: end) : start < end
        if !validRange { return "The end must be after the start." }
        if !(repeatRule?.valid(anchor: start, calendar: calendar) ?? true) { return "Check the repeat settings." }
        return nil
    }

    /// Changing the start keeps the length of the event on the clock face; an all-day event keeps its whole days.
    mutating func setStart(_ value: Date, calendar: Calendar) {
        let next = allDay ? calendar.startOfDay(for: value) : value
        var length: DateComponents
        if allDay {
            let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: start),
                                               to: calendar.startOfDay(for: end)).day ?? 1
            length = DateComponents(day: max(1, days))
        } else if end > start {
            length = JarvisCalendarWallClock.delta(from: start, to: end, calendar: calendar)
        } else {
            length = DateComponents(minute: 1)
        }
        start = next
        end = JarvisCalendarWallClock.shifted(next, by: length, calendar: calendar)
    }
}

/// The "Add to work calendar" switch (#2443), with the desktop app's rules: not shown when the server did not give
/// the field (or the event moved to another calendar), off and not changeable while the event shows as free, and
/// otherwise the event's own value.
public enum JarvisWorkMirrorSwitch: Equatable, Sendable {
    case hidden
    case lockedFree
    case editable(isOn: Bool)

    /// The one line under the switch while it is locked.
    public static let freeExplanation = "An event shown as free is not added to the work calendar."

    /// `isPrimaryCalendar` says whether the draft's calendar is the main one, the only calendar that is mirrored.
    public init(draft: CalendarEventDraft, base: CalendarEventDraft?, isPrimaryCalendar: Bool) {
        guard let isOn = draft.workMirror else {
            self = .hidden
            return
        }
        if let base, !draft.isNew {
            guard base.calendarId == draft.calendarId else {
                self = .hidden
                return
            }
        } else if !isPrimaryCalendar {
            self = .hidden
            return
        }
        self = draft.busy ? .editable(isOn: isOn) : .lockedFree
    }

    /// The `workMirror` value to send: only when the owner changed the switch, and never while it is hidden or
    /// locked. A new event on the main calendar goes to the work calendar unless he turns it off.
    public static func change(draft: CalendarEventDraft, base: CalendarEventDraft?, isPrimaryCalendar: Bool) -> Bool? {
        guard case .editable(let isOn) = Self(draft: draft, base: base, isPrimaryCalendar: isPrimaryCalendar) else {
            return nil
        }
        let original = draft.isNew ? true : base?.workMirror
        return isOn != original ? isOn : nil
    }
}

/// One open event. Changes to an existing single event are saved a moment after they are made, and a pending one is
/// flushed when the editor closes. A new event and a "this and later" change are never sent without the owner's Done:
/// closing any other way leaves them unsent, and the model asks Save, Discard or Keep editing before it replaces
/// them. Nothing is dropped when a save fails: the draft stays and the notice offers Retry.
@MainActor @Observable public final class JarvisCalendarEditSession {
    public enum Phase: Sendable { case loading, ready, failed }

    /// This editor, not its event: two calendars' copies of an event share its id.
    public let identity = UUID()
    public let calendar: Calendar
    public let readOnly: Bool
    public let calendarName: String?
    /// The id of the owner's main calendar, when the calendar list is loaded. Only the main calendar is mirrored to
    /// the work calendar, so a new event elsewhere shows no work switch.
    public var primaryCalendarID: String?

    public var occurrence: CalendarEventDraft
    public private(set) var series = CalendarEventDraft(start: Date())
    public private(set) var scope = JarvisCalendarApplyScope.event
    public private(set) var phase: Phase
    public var repeatRule = JarvisCalendarRecurrenceDraft()
    public var customRepeatOpen = false
    public private(set) var isSaving = false
    public private(set) var isLoadingSeries = false
    public private(set) var seriesLoaded = false
    public private(set) var failure: String?
    public private(set) var refusal: String?
    /// Why Done did nothing: the draft cannot be sent as it is.
    public private(set) var invalid: String?
    /// Why the apply-to choice did not change.
    public private(set) var scopeNotice: String?
    public private(set) var conflict: CalendarEventDraft?
    private var conflictSeries: CalendarEventDraft?
    private var recovery: (offer: CalendarRecoveryOffer, sent: CalendarEventDraft, rule: JarvisCalendarRecurrenceDraft)?
    public private(set) var recoveryNotice: String?
    public var canKeepOriginal: Bool {
        guard let recovery else { return false }
        return !discarded && !readOnly && !isSaving && phase == .ready && needsMatchingMaster &&
            active == recovery.sent && repeatRule == recovery.rule
    }

    private func clearRecovery() {
        recovery = nil
        recoveryNotice = nil
    }

    /// This resolves the interrupted attempt only. The unsaved edit stays open.
    public func keepOriginal() async {
        guard canKeepOriginal, let recovery, let source else { return }
        clearRecovery()
        isSaving = true
        defer { isSaving = false }
        do {
            try await recovery.offer.keepOriginal()
        } catch {
            recoveryNotice = "Could not confirm the original series. Your edits are still unsaved. Check Apple Calendar before trying again."
            return
        }
        guard !discarded else { return }
        failure = nil
        recoveryNotice = "Original kept. The split was not applied. Your edits are still unsaved."
        let latest = try? await source.event(id: active.id, calendarId: active.calendarId)
        if latest?.calendarId != active.calendarId || latest?.recurringEventId != active.recurringEventId ||
            latest?.etag != active.version || latest?.readOnly == true {
            recoveryNotice = "Original kept. The split was not applied. Reopen the event to check its latest version. Your edits are still unsaved."
        }
        await onSaved()
    }
    public private(set) var isDeleted = false
    /// A delete is on its way: closing the editor now would leave nowhere to offer Undo.
    public private(set) var isDeleting = false
    /// "This and later" has been sent; the occurrence this session holds no longer exists.
    public private(set) var isSplit = false

    /// The edit is kept on disk: true only while a draft file really exists for this event.
    public private(set) var draftStored = false
    /// The calendar no longer has the event this draft edits; the draft is kept and nothing is recreated.
    public private(set) var deletedOnServer = false
    /// A send may have changed the calendar without confirming it, or the calendar answered that it holds something
    /// else, so what was read before cannot be trusted.
    public private(set) var hasUnconfirmedChange = false

    private let source: JarvisBackendCalendarSource?
    private let drafts: JarvisDraftStore?
    private var occurrenceBase: CalendarEventDraft?
    private var seriesBase: CalendarEventDraft?
    private var isSwitching = false
    private var touched = false
    private var discarded = false
    private var idempotencyKey = UUID().uuidString
    /// The one stored draft this editor writes and removes; never another calendar's.
    @ObservationIgnored private let draftKey: String
    @ObservationIgnored private var draftHold: UUID?
    private var restoring: JarvisDraftRecord?
    @ObservationIgnored private var isReading = false
    @ObservationIgnored private var saveTask: Task<Void, Never>?
    @ObservationIgnored private var draftTask: Task<Void, Never>?
    @ObservationIgnored private var openingDetail: JarvisTodayCalendarEntry?
    @ObservationIgnored private let onSaved: @MainActor () async -> Void
    @ObservationIgnored private let onDeleted: @MainActor ((@MainActor () async throws -> Void)?) async -> Void

    public init(draft: CalendarEventDraft, source: JarvisBackendCalendarSource?, calendar: Calendar, readOnly: Bool,
                calendarName: String?, drafts: JarvisDraftStore? = nil, restoring: JarvisDraftRecord? = nil,
                primaryCalendarID: String? = nil, openingDetail: JarvisTodayCalendarEntry? = nil,
                onSaved: @escaping @MainActor () async -> Void,
                onDeleted: @escaping @MainActor ((@MainActor () async throws -> Void)?) async -> Void) {
        self.source = source
        self.drafts = drafts
        self.calendar = calendar
        self.readOnly = readOnly
        self.calendarName = calendarName
        self.onSaved = onSaved
        self.onDeleted = onDeleted
        occurrence = draft
        phase = draft.isNew ? .ready : .loading
        occurrenceBase = draft.isNew ? nil : draft
        self.primaryCalendarID = primaryCalendarID
        self.openingDetail = openingDetail
        let stored = restoring ?? drafts?.eventDraft(eventID: draft.id, calendarID: draft.calendarId,
                                                     primaryCalendarID: primaryCalendarID)
        // A new event's id is its own; an existing event's is shared by every calendar that holds it.
        draftKey = stored?.key ?? (draft.isNew
            ? draft.id
            : JarvisCalendarIdentity.calendar(draft.calendarId, primary: primaryCalendarID) + "\n" + draft.id)
        draftHold = drafts?.hold(.event, key: draftKey)
        if let stored, let body = stored.body(JarvisEventDraftBody.self) {
            if body.occurrence.isNew {
                apply(body, from: stored)
                // A create whose answer was lost can meet its own event here; there is nothing to load for a new one.
                phase = .ready
            } else {
                self.restoring = stored
                draftStored = true
            }
        }
    }

    // MARK: Draft

    private var draftBody: JarvisEventDraftBody {
        JarvisEventDraftBody(scope: scope, occurrence: occurrence, occurrenceBase: occurrenceBase, series: series,
                             seriesBase: seriesBase, seriesLoaded: seriesLoaded, repeatRule: repeatRule)
    }

    private func apply(_ body: JarvisEventDraftBody, from record: JarvisDraftRecord) {
        scope = body.scope
        occurrence = body.occurrence
        occurrenceBase = body.occurrenceBase
        series = body.series
        seriesBase = body.seriesBase
        seriesLoaded = body.seriesLoaded
        repeatRule = body.repeatRule
        idempotencyKey = record.idempotencyKey
        touched = true
        draftStored = true
    }

    /// A newer editor of the same event has the stored draft now; this one may still finish its send.
    private var isSuperseded: Bool {
        guard let drafts, let draftHold else { return false }
        return !drafts.isHeld(.event, key: draftKey, by: draftHold)
    }

    private var worthKeeping: Bool {
        guard !readOnly, !isDeleted, !isSplit, hasChanges else { return false }
        if isNew { return touched }
        return true
    }

    /// Stores the edit when there is one worth keeping and removes the file when there is not. True means the edit is
    /// safe on disk or nothing needed keeping; false means the write failed and the edit lives only in memory.
    @discardableResult
    public func persistDraft() -> Bool {
        // A permission change cannot settle a pending edit. Leave the stored
        // fields, scope and original revision intact until save or discard.
        if readOnly { return true }
        guard let drafts, !discarded, !isSuperseded, phase == .ready || deletedOnServer else { return true }
        guard worthKeeping else {
            drafts.remove(.event, key: draftKey)
            draftStored = false
            return true
        }
        do {
            try drafts.write(draftBody.record(key: draftKey, idempotencyKey: idempotencyKey))
            draftStored = true
            return true
        } catch {
            draftStored = false
            return false
        }
    }

    /// Stores the edit and reports whether it is safe, so the editor can close without asking.
    public func keepDraft() -> Bool {
        guard worthKeeping else { return true }
        return drafts != nil && persistDraft() && draftStored
    }

    private static func deletedNotice(kept: Bool) -> String {
        "This event was deleted in the calendar." + (kept ? " Your changes are kept on this phone." : "")
    }

    // A successful split removes the old occurrence. Only a retry of the original PATCH can
    // confirm both resources. Never recreate the event or discard the draft on that 404.
    private func missingTarget() {
        hasUnconfirmedChange = true
        if scope == .following, occurrence.calendarId?.hasPrefix("icloud:") == true {
            failure = "The series may have changed. Retry the same edit or check Apple Calendar."
        } else {
            deletedOnServer = true
            failure = Self.deletedNotice(kept: draftStored)
        }
    }

    /// Throws the edit away on purpose: the owner asked for it.
    public func discardDraft() {
        clearRecovery()
        discarded = true
        draftTask?.cancel()
        draftTask = nil
        if !isSuperseded { drafts?.remove(.event, key: draftKey) }
        draftStored = false
    }

    // MARK: Derived state

    /// The draft the scope names: the whole series for All, the occurrence for the others.
    public var active: CalendarEventDraft { scope == .all ? series : occurrence }
    private var baseline: CalendarEventDraft? { scope == .all ? seriesBase : occurrenceBase }
    public var isNew: Bool { occurrence.isNew }
    public var isInstance: Bool { occurrence.recurringEventId != nil }
    public var isRepeating: Bool { isInstance || occurrence.recurrence?.isEmpty == false }
    public var showsRepeat: Bool { !isInstance || (scope != .event && seriesLoaded) }
    public var repeatCalendar: Calendar {
        var value = calendar
        if let identifier = active.timeZone, let zone = TimeZone(identifier: identifier) { value.timeZone = zone }
        return value
    }

    private var hasChanges: Bool {
        if isNew { return true }
        return differsFromBaseline || (showsRepeat && repeatRule.wasEdited)
    }

    /// Spaces around the title are no change: the calendar trims them, so sending them again would never settle.
    private var differsFromBaseline: Bool {
        var edited = active
        if let baseline, edited.storedTitle == baseline.storedTitle { edited.title = baseline.title }
        return edited != baseline
    }

    /// Something typed or chosen has not been sent yet.
    public var hasUnsavedChanges: Bool { !readOnly && hasChanges }

    /// The draft is sent only when the owner presses Done: a new event with a title, and a "this and later" change.
    public var needsDone: Bool {
        guard !readOnly, !isDeleted, !isSplit, hasChanges else { return false }
        if scope == .following { return true }
        return isNew && !occurrence.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var draftProblem: String? {
        if needsMatchingMaster && (!seriesLoaded || !matchesMaster(series, occurrence: occurrence) ||
            repeatRule.implicitRemoval) {
            return "Reload the series before changing the repeat settings."
        }
        return active.problem(calendar: repeatCalendar, repeatRule: showsRepeat ? repeatRule : nil)
    }

    public var canSave: Bool {
        source != nil && phase == .ready && !readOnly && !isSaving && conflict == nil && !isLoadingSeries
            && !deletedOnServer && draftProblem == nil && (isNew || active.hasVersion) && hasChanges
    }

    public var offersDelete: Bool { active.canDelete != false }

    public var canDelete: Bool {
        source != nil && !isNew && !readOnly && !isSaving && !isLoadingSeries && active.hasVersion && offersDelete
    }

    /// An existing event whose latest version could not be read cannot be changed safely.
    public var needsReload: Bool { phase == .failed || (!isNew && phase == .ready && !active.hasVersion) }

    // MARK: Loading

    public func load() async {
        // The editor box and the Review button can both ask; one read at a time.
        guard !isReading else { return }
        isReading = true
        defer { isReading = false }
        clearRecovery()
        guard !occurrence.isNew else { return }
        // SwiftUI can remount the same editor while the owner checks Apple Calendar.
        if phase == .ready && hasChanges { persistDraft(); return }
        guard let source else {
            phase = .failed
            failure = "Calendar is unavailable."
            return
        }
        phase = .loading
        let stored = restoring
        // A stored edit is compared with the calendar's latest copy; the edit's own base decides which event to read.
        let body = stored?.body(JarvisEventDraftBody.self)
        let target = body.map { $0.scope == .all ? $0.series : $0.occurrence } ?? occurrence
        do {
            // Only a detail fetched for this exact open can replace the editor's initial GET.
            // Restored drafts can target a different occurrence or master and always revalidate.
            let detail = openingDetail
            openingDetail = nil
            let event: JarvisTodayCalendarEntry
            if stored == nil, let detail, detail.id == target.id, detail.calendarId == target.calendarId {
                event = detail
            } else {
                event = try await source.event(id: target.id, calendarId: target.calendarId)
            }
            var latest = CalendarEventDraft(event)
            if body == nil {
                latest.recurringEventId = event.recurringEventId ?? occurrence.recurringEventId
                if latest.calendarId == nil { latest.calendarId = occurrence.calendarId }
                occurrence = latest
                occurrenceBase = latest
                if latest.recurringEventId == nil {
                    repeatRule = JarvisCalendarRecurrenceDraft(rules: event.recurrence ?? [], anchor: event.start,
                                                               calendar: repeatCalendar)
                }
            } else if let stored, let body {
                restoring = nil
                apply(body, from: stored)
                if !needsMatchingMaster {
                    if latest.calendarId == nil { latest.calendarId = target.calendarId }
                    if latest.recurringEventId == nil { latest.recurringEventId = target.recurringEventId }
                }
                if stored.baseVersion == latest.version {
                    if !readOnly { touch() }
                } else if body.scope != .following, !body.repeatRule.wasEdited, active.sameContent(as: latest) {
                    // The calendar already holds these changes: nothing is left to send.
                    adoptSnapshot(latest, sent: active, resetRule: true)
                } else {
                    if !(await presentConflict(latest, source: source)) {
                        phase = .ready
                        return
                    }
                }
            }
            failure = nil
            phase = .ready
            if body != nil { persistDraft() }
        } catch JarvisCalendarSourceError.notFound {
            if let stored, let body {
                restoring = nil
                apply(body, from: stored)
                missingTarget()
                phase = .ready
            } else {
                failure = "The event could not load."
                phase = .failed
            }
        } catch {
            if let stored, let body {
                // Offline: the owner still sees the edit. It is sent against its own base version, so a calendar
                // that moved on rejects it instead of being overwritten.
                restoring = nil
                apply(body, from: stored)
                failure = "The calendar could not be reached. Your changes are kept on this phone."
                phase = .ready
            } else {
                failure = "The event could not load."
                phase = .failed
            }
        }
    }

    /// Changes which events the edit reaches. "This event" and "This and later" share the occurrence's draft, so an
    /// edit made under one stays when the other is chosen. All has its own draft, so a pending edit is sent first;
    /// when that is not possible the choice stays where it is and says why.
    public func choose(_ next: JarvisCalendarApplyScope) async {
        guard next != scope, !isSwitching, !isSaving else { return }
        clearRecovery()
        isSwitching = true
        defer { isSwitching = false }
        scopeNotice = nil
        saveTask?.cancel()
        saveTask = nil
        if (scope == .all) != (next == .all), !isNew, hasChanges {
            if scope == .following {
                scopeNotice = "Press Done to apply the change to this and later, or Close without saving, before choosing All."
                return
            }
            guard await save() else { return }
        }
        if next != .event, !seriesLoaded {
            await loadSeries()
            if !seriesLoaded { return }
        }
        if next == .following, occurrence.calendarId?.hasPrefix("icloud:") == true,
           !matchesMaster(series, occurrence: occurrence) {
            seriesLoaded = false
            failure = "The series changed. Reload the event before editing this and later dates."
            return
        }
        scope = next
        if next == .event, hasChanges, !isNew { touch() }
    }

    private func loadSeries() async {
        guard !seriesLoaded, !isLoadingSeries, let source, let seriesId = occurrence.recurringEventId else { return }
        isLoadingSeries = true
        defer { isLoadingSeries = false }
        do {
            let master = try await source.event(id: seriesId, calendarId: occurrence.calendarId)
            var draft = CalendarEventDraft(master)
            if draft.calendarId == nil { draft.calendarId = occurrence.calendarId }
            series = draft
            seriesBase = draft
            repeatRule = JarvisCalendarRecurrenceDraft(rules: master.recurrence ?? [], anchor: master.start,
                                                       calendar: repeatCalendar)
            seriesLoaded = true
            failure = nil
        } catch {
            failure = "The whole series could not load."
        }
    }

    // MARK: Editing

    /// A "this and later" save splits the series, and what is typed while it runs has nowhere to go afterwards, so
    /// the fields wait. Other saves are repeated until nothing is left, so typing stays open for them.
    public var fieldsLocked: Bool { isSaving && scope == .following }

    func isPrimaryCalendar(_ calendarId: String?) -> Bool {
        JarvisCalendarIdentity.calendar(calendarId, primary: primaryCalendarID) == "primary"
    }

    /// The "Add to work calendar" switch for the open draft.
    public var workMirrorSwitch: JarvisWorkMirrorSwitch {
        JarvisWorkMirrorSwitch(draft: active, base: baseline, isPrimaryCalendar: isPrimaryCalendar(active.calendarId))
    }

    public func setWorkMirror(_ isOn: Bool) {
        guard case .editable = workMirrorSwitch else { return }
        update { $0.workMirror = isOn }
    }

    public func update(_ change: (inout CalendarEventDraft) -> Void) {
        guard !readOnly, !fieldsLocked else { return }
        if scope == .all { change(&series) } else { change(&occurrence) }
        touch()
    }

    public func updateRepeat(_ change: (inout JarvisCalendarRecurrenceDraft, Date, Calendar) -> Void) {
        guard !readOnly, !fieldsLocked else { return }
        change(&repeatRule, active.start, repeatCalendar)
        touch()
    }

    public func setAllDay(_ enabled: Bool) {
        let calendar = self.calendar
        update { draft in
            guard draft.allDay != enabled else { return }
            draft.allDay = enabled
            if enabled {
                draft.start = calendar.startOfDay(for: draft.start)
                draft.end = calendar.startOfDay(for: draft.end)
                if draft.end <= draft.start {
                    draft.end = calendar.date(byAdding: .day, value: 1, to: draft.start) ?? draft.start
                }
            } else if draft.end <= draft.start {
                draft.end = calendar.date(byAdding: .minute, value: CalendarEventDraft.defaultMinutes, to: draft.start)
                    ?? draft.start
            }
        }
    }

    public func setStart(_ value: Date) {
        let calendar = self.calendar
        update { $0.setStart(value, calendar: calendar) }
    }

    public func setEnd(_ value: Date) {
        let calendar = self.calendar
        update { $0.end = $0.allDay ? calendar.startOfDay(for: value) : value }
    }

    private func touch() {
        clearRecovery()
        failure = nil
        refusal = nil
        invalid = nil
        scopeNotice = nil
        touched = true
        saveTask?.cancel()
        saveTask = nil
        scheduleDraftWrite()
        guard !isNew, scope != .following, !deletedOnServer else { return }
        saveTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(900))
            guard !Task.isCancelled, let self else { return }
            // From here it is a request in flight, which a later edit must not cancel.
            self.saveTask = nil
            await self.save(announcing: false)
        }
    }

    /// The edit reaches the disk a moment after typing stops, well before the autosave sends it.
    private func scheduleDraftWrite() {
        guard drafts != nil else { return }
        draftTask?.cancel()
        draftTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(300))
            guard !Task.isCancelled, let self else { return }
            self.persistDraft()
        }
    }

    /// Stops a save that has not started, for when the editor is closed without saving.
    public func cancelPending() {
        saveTask?.cancel()
        saveTask = nil
    }

    // MARK: Saving

    /// Flushes what is pending. False means the editor should stay open: the change could not be saved, and the
    /// notice says why. A new event and a "this and later" change are never sent from here unless `confirmed`, which
    /// only the owner's Done sets. Edits typed while a save was running are saved again before the editor closes.
    public func finish(confirmed: Bool = false) async -> Bool {
        cancelPending()
        while isSaving, !Task.isCancelled { try? await Task.sleep(for: .milliseconds(40)) }
        if isDeleted || isSplit || readOnly { return true }
        if !hasChanges { return true }
        if needsDone, !confirmed { return false }
        if conflict != nil || phase != .ready { return false }
        for _ in 0..<Self.finishRounds {
            guard await save() else { return false }
            cancelPending()
            if isSplit || !hasChanges { return true }
        }
        return false
    }

    private static let finishRounds = 5

    /// Leaving without a press, such as a swipe: a pending change is sent, one whose send already failed is only
    /// kept, as Close keeps it.
    public func leave() async {
        while isSaving, !Task.isCancelled { try? await Task.sleep(for: .milliseconds(40)) }
        guard failure == nil, refusal == nil else {
            cancelPending()
            persistDraft()
            return
        }
        _ = await finish()
    }

    @discardableResult
    public func save() async -> Bool { await save(announcing: true) }

    @discardableResult
    private func save(announcing: Bool) async -> Bool {
        if announcing, hasChanges, !readOnly, phase == .ready, conflict == nil, !isSaving, !isLoadingSeries,
           let problem = draftProblem {
            invalid = problem
            return false
        }
        guard canSave, let source else { return !hasChanges }
        clearRecovery()
        isSaving = true
        failure = nil
        refusal = nil
        invalid = nil
        // The edit is on disk before it is sent, so a send that never answers loses nothing.
        persistDraft()
        defer { persistDraft() }
        defer { isSaving = false }
        let savedScope = scope
        let draft = active
        let base = baseline
        let sentRule = repeatRule
        let usesRule = showsRepeat
        let recurrence = usesRule
            ? repeatRule.payload(allDay: draft.allDay, calendar: repeatCalendar,
                                 convertingDateKind: base.map { $0.allDay != draft.allDay } ?? false)
            : nil
        let link: JarvisCalendarNoteLink = base?.noteId != nil && draft.noteId == nil ? .remove : .unchanged
        // Reminders and busy/free go out only when the owner changed them; what the calendar holds stays otherwise.
        let originalReminders = base?.reminders ?? JarvisCalendarReminders()
        let reminders = draft.reminders != originalReminders ? draft.reminders : nil
        let transparency = draft.busy != (base?.busy ?? true) ? (draft.busy ? "busy" : "free") : nil
        let workMirror = JarvisWorkMirrorSwitch.change(draft: draft, base: base,
                                                       isPrimaryCalendar: isPrimaryCalendar(draft.calendarId))
        // Place and notes follow the same rule: the calendar keeps its own copy unless the owner changed it.
        let location = draft.location != (base?.location ?? "") ? draft.location : nil
        let notes = draft.description != (base?.description ?? "") ? draft.description : nil
        do {
            try await source.save(
                id: draft.id, title: draft.title, start: draft.start, end: draft.end, allDay: draft.allDay,
                calendar: calendar, version: draft.isNew ? nil : draft.version, location: location,
                description: notes, recurrence: recurrence, calendarId: draft.calendarId,
                reminders: reminders, transparency: transparency, noteLink: link, workMirror: workMirror,
                following: savedScope == .following
            )
            hasUnconfirmedChange = false
            if savedScope == .following {
                isSplit = true
                await onSaved()
                return true
            }
            var committed = draft
            if let recurrence { committed.recurrence = recurrence }
            await adopt(sent: committed, scope: savedScope, rule: sentRule, usesRule: usesRule, source: source)
            await onSaved()
            if conflict != nil { return false }
            if differsFromBaseline { touch() }
            return true
        } catch JarvisCalendarSourceError.conflict {
            if await resolveConflict(sent: draft, scope: savedScope, ruleEdited: usesRule && sentRule.wasEdited,
                                     source: source) {
                await onSaved()
                if differsFromBaseline { touch() }
                return true
            }
        } catch JarvisCalendarSourceError.notFound {
            // The event is gone from the calendar: the edit is kept, and nothing is recreated behind the owner's back.
            persistDraft()
            missingTarget()
        } catch JarvisCalendarSourceError.refused(let reason) {
            refusal = reason
        } catch let offer as CalendarRecoveryOffer {
            hasUnconfirmedChange = true
            guard !discarded, needsMatchingMaster, savedScope == .following, active == draft, repeatRule == sentRule else { return false }
            recovery = (offer, draft, sentRule)
        } catch JarvisCalendarSourceError.partlyChanged(let reason) {
            hasUnconfirmedChange = true
            persistDraft()
            failure = reason
        } catch JarvisCalendarSourceError.readOnly {
            failure = "This calendar is read only."
        } catch {
            hasUnconfirmedChange = true
            persistDraft()
            failure = draftStored ? "Could not save. Kept on this phone." : "Could not save."
        }
        return false
    }

    /// A conflict can mean the save already landed and only its answer was lost, so the event is read again before the
    /// owner is asked. True: the calendar holds exactly this content, which is now the base. False: the owner decides
    /// (`conflict` is set) or the notice says why the event could not be checked.
    private func resolveConflict(sent draft: CalendarEventDraft, scope savedScope: JarvisCalendarApplyScope,
                                 ruleEdited: Bool, source: JarvisBackendCalendarSource) async -> Bool {
        let latest: CalendarEventDraft
        do {
            latest = CalendarEventDraft(try await source.event(id: draft.id, calendarId: draft.calendarId))
        } catch JarvisCalendarSourceError.notFound {
            persistDraft()
            missingTarget()
            return false
        } catch {
            persistDraft()
            failure = draft.isNew
                ? "The calendar could not confirm this event." + (draftStored ? " Kept on this phone." : "")
                : "The event changed in the calendar and its latest version could not load."
            return false
        }
        if savedScope != .following, !ruleEdited, draft.sameContent(as: latest) {
            adoptSnapshot(latest, sent: draft, resetRule: !repeatRule.wasEdited)
            return conflict == nil
        }
        if draft.isNew, scope != .all {
            // This id already exists: the owner chooses between the calendar's event and the new one. The edit is
            // compared with the calendar's copy, so keeping it replaces only what differs.
            occurrence.isNew = false
            occurrence.version = latest.version
            occurrenceBase = latest
            if occurrenceBase?.calendarId == nil { occurrenceBase?.calendarId = occurrence.calendarId }
        }
        _ = await presentConflict(latest, source: source)
        return false
    }

    // iCloud occurrences and their master share one CalDAV resource and one ETag.
    // Google has independent revisions. Its occurrence tag must remain independent.
    private var needsMatchingMaster: Bool {
        scope == .following && occurrence.calendarId?.hasPrefix("icloud:") == true
    }

    private func matchesMaster(_ master: CalendarEventDraft, occurrence date: CalendarEventDraft) -> Bool {
        date.hasVersion && date.version == master.version && date.recurringEventId == master.id &&
            date.calendarId == master.calendarId && master.recurringEventId == nil &&
            master.recurrence?.contains { $0.uppercased().hasPrefix("RRULE:") } == true
    }

    private func presentConflict(_ latest: CalendarEventDraft, source: JarvisBackendCalendarSource) async -> Bool {
        hasUnconfirmedChange = true
        conflictSeries = nil
        if needsMatchingMaster {
            guard latest.id == occurrence.id, latest.calendarId == occurrence.calendarId,
                  let id = latest.recurringEventId, id == occurrence.recurringEventId,
                  let event = try? await source.event(id: id, calendarId: latest.calendarId),
                  matchesMaster(CalendarEventDraft(event), occurrence: latest) else {
                failure = "The series changed and its current rule could not be verified. Your changes are kept. Try again."
                return false
            }
            conflictSeries = CalendarEventDraft(event)
        }
        conflict = latest
        return true
    }

    private func conflictRuleBase(_ latest: CalendarEventDraft) -> CalendarEventDraft {
        guard let master = conflictSeries else { return latest }
        series = master
        seriesBase = master
        seriesLoaded = true
        conflictSeries = nil
        return master
    }

    /// Keep a revision and its fields together. Reapply only edits made while the save was in flight.
    private func adoptSnapshot(_ latest: CalendarEventDraft, sent: CalendarEventDraft, resetRule: Bool) {
        var fresh = latest
        if fresh.calendarId == nil { fresh.calendarId = sent.calendarId }
        if fresh.recurringEventId == nil { fresh.recurringEventId = sent.recurringEventId }
        var merged = Self.overlay(active, changesSince: sent, onto: fresh)
        // Keep the text as typed when the calendar stores the same: a trailing space must survive its own save.
        if merged.storedTitle == active.storedTitle { merged.title = active.title }
        // When the two devices changed the same field, applying the changes in the opposite order
        // gives a different result. Keep the local draft and use the existing conflict sheet.
        let remoteLast = Self.overlay(fresh, changesSince: sent, onto: active)
        // Recurrence is edited separately from the event fields. A new end (including
        // a cut on another device) must be reviewed before a pending interval can use
        // that revision. Keep both versions until the owner uses the conflict sheet.
        let pendingRule = showsRepeat && !resetRule && repeatRule.wasEdited
        let changedRule = (fresh.recurrence ?? []) != (sent.recurrence ?? []) ||
            fresh.start != sent.start || fresh.allDay != sent.allDay || fresh.timeZone != sent.timeZone
        if !merged.sameContent(as: remoteLast) || (pendingRule && changedRule) {
            if scope == .all { seriesBase = sent } else { occurrenceBase = sent }
            conflict = fresh
            return
        }
        if scope == .all {
            seriesBase = fresh
            series = merged
        } else {
            occurrenceBase = fresh
            occurrence = merged
        }
        if pendingRule {
            repeatRule.rebase(rules: fresh.recurrence ?? [], anchor: fresh.start, calendar: repeatCalendar)
        } else if resetRule {
            repeatRule = JarvisCalendarRecurrenceDraft(rules: fresh.recurrence ?? [], anchor: fresh.start,
                                                       calendar: repeatCalendar)
        }
    }

    /// After a save the event is read again for its new version, so the next change does not conflict with itself.
    private func adopt(sent: CalendarEventDraft, scope savedScope: JarvisCalendarApplyScope,
                       rule: JarvisCalendarRecurrenceDraft, usesRule: Bool,
                       source: JarvisBackendCalendarSource) async {
        var saved = sent
        saved.isNew = false
        if let latest = try? await source.event(id: sent.id, calendarId: sent.calendarId) {
            if usesRule { repeatRule.keepChanges(after: rule) }
            adoptSnapshot(CalendarEventDraft(latest), sent: sent, resetRule: usesRule && !repeatRule.wasEdited)
            return
        }
        if savedScope == .all {
            seriesBase = saved
            series.version = saved.version
            series.isNew = false
        } else {
            occurrenceBase = saved
            occurrence.version = saved.version
            occurrence.isNew = false
        }
    }

    // MARK: Conflict

    private func loadLatestAfterConflict() async {
        guard let source else { return }
        do {
            let latest = try await source.event(id: active.id, calendarId: active.calendarId)
            _ = await presentConflict(CalendarEventDraft(latest), source: source)
        } catch {
            failure = "The event changed in the calendar and its latest version could not load."
        }
    }

    /// What to show while a change waits for the owner. `mine` is built the way `keepMyChanges` builds it.
    public var conflictReview: JarvisCalendarConflictReview? {
        guard !readOnly, let latest = conflict else { return nil }
        var myRepeat: JarvisCalendarRecurrenceDraft?
        var latestRepeat: JarvisCalendarRecurrenceDraft?
        if showsRepeat, repeatRule.wasEdited {
            let master = conflictSeries ?? latest
            var kept = repeatRule
            kept.rebase(rules: master.recurrence ?? [], anchor: master.start, calendar: repeatCalendar)
            myRepeat = kept
            latestRepeat = JarvisCalendarRecurrenceDraft(rules: master.recurrence ?? [], anchor: master.start,
                                                         calendar: repeatCalendar)
        }
        return JarvisCalendarConflictReview(
            scope: isRepeating ? scope : nil,
            mine: baseline.map { Self.overlay(active, changesSince: $0, onto: latest) } ?? latest,
            latest: latest, myRepeat: myRepeat, latestRepeat: latestRepeat
        )
    }

    public func useLatest() {
        guard let latest = conflict else { return }
        if scope == .all {
            series = latest
            seriesBase = latest
        } else {
            occurrence = latest
            occurrenceBase = latest
        }
        let ruleBase = conflictRuleBase(latest)
        repeatRule = JarvisCalendarRecurrenceDraft(rules: ruleBase.recurrence ?? [], anchor: ruleBase.start,
                                                   calendar: repeatCalendar)
        conflict = nil
        persistDraft()
    }

    private static func overlay(_ mine: CalendarEventDraft, changesSince base: CalendarEventDraft,
                                onto latest: CalendarEventDraft) -> CalendarEventDraft {
        var merged = latest
        if mine.storedTitle != base.storedTitle { merged.title = mine.title }
        if mine.location != base.location { merged.location = mine.location }
        if mine.description != base.description { merged.description = mine.description }
        if mine.start != base.start || mine.end != base.end || mine.allDay != base.allDay {
            merged.start = mine.start
            merged.end = mine.end
            merged.allDay = mine.allDay
        }
        if mine.busy != base.busy { merged.busy = mine.busy }
        if mine.reminders != base.reminders { merged.reminders = mine.reminders }
        if mine.noteId != base.noteId { merged.noteId = mine.noteId }
        if mine.workMirror != base.workMirror, merged.workMirror != nil { merged.workMirror = mine.workMirror }
        return merged
    }

    /// The owner's edits go onto the calendar's latest copy; what the owner did not touch comes from the calendar.
    public func keepMyChanges() {
        guard let latest = conflict, let base = baseline else { useLatest(); return }
        let merged = Self.overlay(active, changesSince: base, onto: latest)
        if scope == .all {
            series = merged
            seriesBase = latest
        } else {
            occurrence = merged
            occurrenceBase = latest
        }
        let ruleBase = conflictRuleBase(latest)
        if showsRepeat {
            repeatRule.rebase(rules: ruleBase.recurrence ?? [], anchor: ruleBase.start, calendar: repeatCalendar)
        }
        conflict = nil
        touch()
        persistDraft()
    }

    // MARK: Delete

    /// Deletes what the scope names. Only a single event that does not repeat can be brought back, and it comes back
    /// as a new event without its guests: the calendar does not tell the app who they are.
    public func delete() async {
        cancelPending()
        guard canDelete, let source, let version = active.version else { return }
        isSaving = true
        isDeleting = true
        defer {
            isSaving = false
            isDeleting = false
        }
        let draft = active
        let deletedScope = scope
        let wasRepeating = isRepeating
        do {
            try await source.delete(id: draft.id, version: version, calendarId: draft.calendarId,
                                    following: deletedScope == .following)
            isDeleted = true
            discardDraft()
            var undo: (@MainActor () async throws -> Void)?
            if !wasRepeating {
                let calendar = self.calendar
                undo = {
                    var back = draft
                    back.id = CalendarEventDraft.newIdentifier()
                    try await source.save(
                        id: back.id, title: back.title, start: back.start, end: back.end, allDay: back.allDay,
                        calendar: calendar, version: nil, location: back.location, description: back.description,
                        recurrence: draft.recurrence, calendarId: back.calendarId, reminders: back.reminders,
                        transparency: back.busy ? "busy" : "free",
                        noteLink: back.noteId.map { JarvisCalendarNoteLink.set($0) } ?? .unchanged
                    )
                }
            }
            await onDeleted(undo)
        } catch JarvisCalendarSourceError.conflict {
            await loadLatestAfterConflict()
        } catch JarvisCalendarSourceError.refused(let reason) {
            refusal = reason
        } catch JarvisCalendarSourceError.readOnly {
            failure = "This calendar is read only."
        } catch {
            hasUnconfirmedChange = true
            failure = "Could not delete the event."
        }
    }
}

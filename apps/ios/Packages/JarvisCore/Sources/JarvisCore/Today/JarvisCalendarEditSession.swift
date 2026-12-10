import Foundation
import Observation

/// Which events a change to a repeating event reaches.
public enum JarvisCalendarApplyScope: String, CaseIterable, Identifiable, Sendable {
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
public struct CalendarEventDraft: Identifiable, Equatable, Sendable {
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

/// One open event. Changes to an existing single event are saved a moment after they are made, and a pending one is
/// flushed when the editor closes. A new event and a "this and later" change are never sent without the owner's Done:
/// closing any other way leaves them unsent, and the model asks Save, Discard or Keep editing before it replaces
/// them. Nothing is dropped when a save fails: the draft stays and the notice offers Retry.
@MainActor @Observable public final class JarvisCalendarEditSession {
    public enum Phase: Sendable { case loading, ready, failed }

    public let calendar: Calendar
    public let readOnly: Bool
    public let calendarName: String?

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
    public private(set) var isDeleted = false
    /// "This and later" has been sent; the occurrence this session holds no longer exists.
    public private(set) var isSplit = false

    private let source: JarvisBackendCalendarSource?
    private var occurrenceBase: CalendarEventDraft?
    private var seriesBase: CalendarEventDraft?
    private var isSwitching = false
    @ObservationIgnored private var saveTask: Task<Void, Never>?
    @ObservationIgnored private let onSaved: @MainActor () async -> Void
    @ObservationIgnored private let onDeleted: @MainActor ((@MainActor () async throws -> Void)?) async -> Void

    public init(draft: CalendarEventDraft, source: JarvisBackendCalendarSource?, calendar: Calendar, readOnly: Bool,
                calendarName: String?, onSaved: @escaping @MainActor () async -> Void,
                onDeleted: @escaping @MainActor ((@MainActor () async throws -> Void)?) async -> Void) {
        self.source = source
        self.calendar = calendar
        self.readOnly = readOnly
        self.calendarName = calendarName
        self.onSaved = onSaved
        self.onDeleted = onDeleted
        occurrence = draft
        phase = draft.isNew ? .ready : .loading
        occurrenceBase = draft.isNew ? nil : draft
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
        return active != baseline || (showsRepeat && repeatRule.wasEdited)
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
        active.problem(calendar: repeatCalendar, repeatRule: showsRepeat ? repeatRule : nil)
    }

    public var canSave: Bool {
        source != nil && phase == .ready && !readOnly && !isSaving && conflict == nil && !isLoadingSeries
            && draftProblem == nil && (isNew || active.hasVersion) && hasChanges
    }

    public var canDelete: Bool {
        source != nil && !isNew && !readOnly && !isSaving && !isLoadingSeries && active.hasVersion
    }

    /// An existing event whose latest version could not be read cannot be changed safely.
    public var needsReload: Bool { phase == .failed || (!isNew && phase == .ready && !active.hasVersion) }

    // MARK: Loading

    public func load() async {
        guard !occurrence.isNew else { return }
        guard let source else {
            phase = .failed
            failure = "Calendar is unavailable."
            return
        }
        phase = .loading
        do {
            let event = try await source.event(id: occurrence.id, calendarId: occurrence.calendarId)
            var latest = CalendarEventDraft(event)
            latest.recurringEventId = event.recurringEventId ?? occurrence.recurringEventId
            if latest.calendarId == nil { latest.calendarId = occurrence.calendarId }
            occurrence = latest
            occurrenceBase = latest
            if latest.recurringEventId == nil {
                repeatRule = JarvisCalendarRecurrenceDraft(rules: event.recurrence ?? [], anchor: event.start,
                                                           calendar: repeatCalendar)
            }
            failure = nil
            phase = .ready
        } catch {
            failure = "The event could not load."
            phase = .failed
        }
    }

    /// Changes which events the edit reaches. "This event" and "This and later" share the occurrence's draft, so an
    /// edit made under one stays when the other is chosen. All has its own draft, so a pending edit is sent first;
    /// when that is not possible the choice stays where it is and says why.
    public func choose(_ next: JarvisCalendarApplyScope) async {
        guard next != scope, !isSwitching, !isSaving else { return }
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
        failure = nil
        refusal = nil
        invalid = nil
        scopeNotice = nil
        saveTask?.cancel()
        saveTask = nil
        guard !isNew, scope != .following else { return }
        saveTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(900))
            guard !Task.isCancelled, let self else { return }
            // From here it is a request in flight, which a later edit must not cancel.
            self.saveTask = nil
            await self.save(announcing: false)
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
        isSaving = true
        failure = nil
        refusal = nil
        invalid = nil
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
        // Place and notes follow the same rule: the calendar keeps its own copy unless the owner changed it.
        let location = draft.location != (base?.location ?? "") ? draft.location : nil
        let notes = draft.description != (base?.description ?? "") ? draft.description : nil
        do {
            try await source.save(
                id: draft.id, title: draft.title, start: draft.start, end: draft.end, allDay: draft.allDay,
                calendar: calendar, version: draft.isNew ? nil : draft.version, location: location,
                description: notes, recurrence: recurrence, calendarId: draft.calendarId,
                reminders: reminders, transparency: transparency, noteLink: link,
                following: savedScope == .following
            )
            if savedScope == .following {
                isSplit = true
                await onSaved()
                return true
            }
            await adopt(sent: draft, scope: savedScope, rule: sentRule, usesRule: usesRule, source: source)
            await onSaved()
            if active != baseline { touch() }
            return true
        } catch JarvisCalendarSourceError.conflict {
            await loadLatestAfterConflict()
        } catch JarvisCalendarSourceError.refused(let reason) {
            refusal = reason
        } catch JarvisCalendarSourceError.readOnly {
            failure = "This calendar is read only."
        } catch {
            failure = "Could not save. Kept on this phone."
        }
        return false
    }

    /// After a save the event is read again for its new version, so the next change does not conflict with itself.
    private func adopt(sent: CalendarEventDraft, scope savedScope: JarvisCalendarApplyScope,
                       rule: JarvisCalendarRecurrenceDraft, usesRule: Bool,
                       source: JarvisBackendCalendarSource) async {
        var saved = sent
        saved.isNew = false
        if let latest = try? await source.event(id: sent.id, calendarId: sent.calendarId) {
            saved.version = latest.etag
            if usesRule, repeatRule == rule {
                repeatRule = JarvisCalendarRecurrenceDraft(rules: latest.recurrence ?? [], anchor: latest.start,
                                                           calendar: repeatCalendar)
            }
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
            conflict = CalendarEventDraft(latest)
        } catch {
            failure = "The event changed in the calendar and its latest version could not load."
        }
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
        repeatRule = JarvisCalendarRecurrenceDraft(rules: latest.recurrence ?? [], anchor: latest.start,
                                                   calendar: repeatCalendar)
        conflict = nil
    }

    /// The owner's edits go onto the calendar's latest copy; what the owner did not touch comes from the calendar.
    public func keepMyChanges() {
        guard let latest = conflict, let base = baseline else { useLatest(); return }
        let mine = active
        var merged = latest
        if mine.title != base.title { merged.title = mine.title }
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
        if scope == .all {
            series = merged
            seriesBase = latest
        } else {
            occurrence = merged
            occurrenceBase = latest
        }
        if showsRepeat {
            repeatRule.rebase(rules: latest.recurrence ?? [], anchor: latest.start, calendar: repeatCalendar)
        }
        conflict = nil
        touch()
    }

    // MARK: Delete

    /// Deletes what the scope names. Only a single event that does not repeat can be brought back, and it comes back
    /// as a new event without its guests: the calendar does not tell the app who they are.
    public func delete() async {
        cancelPending()
        guard canDelete, let source, let version = active.version else { return }
        isSaving = true
        defer { isSaving = false }
        let draft = active
        let deletedScope = scope
        let wasRepeating = isRepeating
        do {
            try await source.delete(id: draft.id, version: version, calendarId: draft.calendarId,
                                    following: deletedScope == .following)
            isDeleted = true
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
            failure = "Could not delete the event."
        }
    }
}

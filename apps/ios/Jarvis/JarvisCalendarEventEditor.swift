import JarvisCore
import SwiftUI

/// Which events a change to a repeating event reaches.
enum JarvisCalendarApplyScope: String, CaseIterable, Identifiable {
    case event, following, all

    var id: String { rawValue }
    var title: String {
        switch self {
        case .event: "This event"
        case .following: "This and later"
        case .all: "All"
        }
    }
}

/// The fields of one event while it is being edited.
struct CalendarEventDraft: Identifiable, Equatable {
    var id: String
    var version: String?
    var isNew: Bool
    var recurringEventId: String?
    var recurrence: [String]?
    var timeZone: String?
    var title: String
    var start: Date
    var end: Date
    var allDay: Bool
    var location: String
    var description: String
    var calendarId: String?
    var busy: Bool
    var reminders: JarvisCalendarReminders
    var noteId: String?
    var hasVersion: Bool { version?.isEmpty == false }

    init(_ event: JarvisTodayCalendarEntry) {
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

    init(start: Date) {
        id = Self.newIdentifier()
        version = nil
        isNew = true
        recurringEventId = nil
        recurrence = nil
        timeZone = nil
        title = ""
        self.start = start
        end = start.addingTimeInterval(TimeInterval(JarvisCalendarMetrics.defaultEventMinutes * 60))
        allDay = false
        location = ""
        description = ""
        calendarId = nil
        busy = true
        reminders = JarvisCalendarReminders()
        noteId = nil
    }

    static func newIdentifier() -> String {
        UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
    }

    func valid(calendar: Calendar, repeatRule: JarvisCalendarRecurrenceDraft?) -> Bool {
        guard !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        let validRange = allDay ? calendar.startOfDay(for: start) < calendar.startOfDay(for: end) : start < end
        return validRange && (repeatRule?.valid(anchor: start, calendar: calendar) ?? true)
    }
}

/// One open event. Changes to an existing event are saved a moment after they are made; a new event is created as
/// soon as it has a title. Nothing is dropped when a save fails: the draft stays and the notice offers Retry.
@MainActor @Observable final class JarvisCalendarEditSession {
    enum Phase { case loading, ready, failed }

    let source: JarvisBackendCalendarSource?
    let calendar: Calendar
    let readOnly: Bool
    let calendarName: String?

    var occurrence: CalendarEventDraft
    var series = CalendarEventDraft(start: Date())
    var scope = JarvisCalendarApplyScope.event
    var phase: Phase
    var repeatRule = JarvisCalendarRecurrenceDraft()
    var customRepeatOpen = false
    var isSaving = false
    var isLoadingSeries = false
    var seriesLoaded = false
    var failure: String?
    var refusal: String?
    var conflict: CalendarEventDraft?
    var isDeleted = false

    private var occurrenceBase: CalendarEventDraft?
    private var seriesBase: CalendarEventDraft?
    @ObservationIgnored private var saveTask: Task<Void, Never>?
    @ObservationIgnored private let onSaved: () async -> Void
    @ObservationIgnored private let onDeleted: ((() async -> Void)?) async -> Void

    init(draft: CalendarEventDraft, source: JarvisBackendCalendarSource?, calendar: Calendar, readOnly: Bool,
         calendarName: String?, onSaved: @escaping () async -> Void,
         onDeleted: @escaping ((() async -> Void)?) async -> Void) {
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

    var active: CalendarEventDraft { scope == .event ? occurrence : series }
    private var baseline: CalendarEventDraft? { scope == .event ? occurrenceBase : seriesBase }
    var isNew: Bool { occurrence.isNew }
    var isInstance: Bool { occurrence.recurringEventId != nil }
    var isRepeating: Bool { isInstance || occurrence.recurrence?.isEmpty == false }
    var showsRepeat: Bool { !isInstance || (scope != .event && seriesLoaded) }
    var repeatCalendar: Calendar {
        var value = calendar
        if let identifier = active.timeZone, let zone = TimeZone(identifier: identifier) { value.timeZone = zone }
        return value
    }

    private var hasChanges: Bool {
        if isNew && scope == .event { return true }
        return active != baseline || (showsRepeat && repeatRule.wasEdited)
    }

    var canSave: Bool {
        source != nil && phase == .ready && !readOnly && !isSaving && conflict == nil && !isLoadingSeries
            && active.valid(calendar: repeatCalendar, repeatRule: showsRepeat ? repeatRule : nil)
            && (isNew || active.hasVersion) && hasChanges
    }

    /// An existing event whose latest version could not be read cannot be changed safely.
    var needsReload: Bool { phase == .failed || (!isNew && phase == .ready && !active.hasVersion) }

    // MARK: Loading

    func load() async {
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

    func choose(_ next: JarvisCalendarApplyScope) {
        guard next != scope else { return }
        scope = next
        if next != .event { Task { await loadSeries() } }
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
            scope = .event
        }
    }

    // MARK: Editing

    func update(_ change: (inout CalendarEventDraft) -> Void) {
        guard !readOnly else { return }
        if scope == .event { change(&occurrence) } else { change(&series) }
        touch()
    }

    func updateRepeat(_ change: (inout JarvisCalendarRecurrenceDraft, Date, Calendar) -> Void) {
        guard !readOnly else { return }
        change(&repeatRule, active.start, repeatCalendar)
        touch()
    }

    func setAllDay(_ enabled: Bool) {
        update { draft in
            guard draft.allDay != enabled else { return }
            draft.allDay = enabled
            if enabled {
                draft.start = calendar.startOfDay(for: draft.start)
                draft.end = calendar.startOfDay(for: draft.end)
                if draft.end <= draft.start {
                    draft.end = calendar.date(byAdding: .day, value: 1, to: draft.start) ?? draft.start.addingTimeInterval(86_400)
                }
            } else if draft.end <= draft.start {
                draft.end = draft.start.addingTimeInterval(TimeInterval(JarvisCalendarMetrics.defaultEventMinutes * 60))
            }
        }
    }

    /// Changing the start keeps the length of the event.
    func setStart(_ value: Date) {
        update { draft in
            let length = draft.end.timeIntervalSince(draft.start)
            let next = draft.allDay ? calendar.startOfDay(for: value) : value
            draft.start = next
            draft.end = next.addingTimeInterval(max(length, draft.allDay ? 86_400 : 60))
        }
    }

    func setEnd(_ value: Date) {
        update { $0.end = $0.allDay ? calendar.startOfDay(for: value) : value }
    }

    private func touch() {
        failure = nil
        refusal = nil
        guard scope != .following else { return }
        saveTask?.cancel()
        saveTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(900))
            guard !Task.isCancelled else { return }
            await self?.save()
        }
    }

    // MARK: Saving

    /// Flushes what is pending. False means the editor should stay open because the change could not be saved.
    func finish() async -> Bool {
        saveTask?.cancel()
        if isDeleted || readOnly { return true }
        if isNew, occurrence.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return true }
        if !hasChanges { return true }
        if conflict != nil || phase != .ready { return false }
        return await save()
    }

    @discardableResult
    func save() async -> Bool {
        guard canSave, let source else { return !hasChanges }
        isSaving = true
        failure = nil
        refusal = nil
        defer { isSaving = false }
        let draft = active
        let base = baseline
        let sentRule = repeatRule
        let usesRule = showsRepeat
        let recurrence = usesRule
            ? repeatRule.payload(allDay: draft.allDay, calendar: repeatCalendar,
                                 convertingDateKind: base.map { $0.allDay != draft.allDay } ?? false)
            : nil
        let link: JarvisCalendarNoteLink = base?.noteId != nil && draft.noteId == nil ? .remove : .unchanged
        do {
            try await source.save(
                id: draft.id, title: draft.title, start: draft.start, end: draft.end, allDay: draft.allDay,
                calendar: calendar, version: draft.isNew ? nil : draft.version, location: draft.location,
                description: draft.description, recurrence: recurrence, calendarId: draft.calendarId,
                reminders: draft.reminders, transparency: draft.busy ? "busy" : "free", noteLink: link,
                following: scope == .following
            )
            if scope == .following {
                await onSaved()
                return true
            }
            await adopt(sent: draft, rule: sentRule, usesRule: usesRule, source: source)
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
    private func adopt(sent: CalendarEventDraft, rule: JarvisCalendarRecurrenceDraft, usesRule: Bool,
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
        if scope == .event {
            occurrenceBase = saved
            occurrence.version = saved.version
            occurrence.isNew = false
        } else {
            seriesBase = saved
            series.version = saved.version
            series.isNew = false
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

    func useLatest() {
        guard let latest = conflict else { return }
        if scope == .event {
            occurrence = latest
            occurrenceBase = latest
        } else {
            series = latest
            seriesBase = latest
        }
        repeatRule = JarvisCalendarRecurrenceDraft(rules: latest.recurrence ?? [], anchor: latest.start,
                                                   calendar: repeatCalendar)
        conflict = nil
    }

    func keepMyChanges() {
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
        if scope == .event {
            occurrence = merged
            occurrenceBase = latest
        } else {
            series = merged
            seriesBase = latest
        }
        if showsRepeat {
            repeatRule.rebase(rules: latest.recurrence ?? [], anchor: latest.start, calendar: repeatCalendar)
        }
        conflict = nil
        touch()
    }

    // MARK: Delete

    /// Deletes what the scope names. Only a single event that does not repeat can be brought back.
    func delete() async {
        saveTask?.cancel()
        guard !isNew, !readOnly, let source, let version = active.version, !version.isEmpty else { return }
        isSaving = true
        defer { isSaving = false }
        let draft = active
        let wasRepeating = isRepeating
        do {
            try await source.delete(id: draft.id, version: version, calendarId: draft.calendarId,
                                    following: scope == .following)
            isDeleted = true
            var undo: (() async -> Void)?
            if !wasRepeating {
                let calendar = self.calendar
                undo = {
                    var back = draft
                    back.id = CalendarEventDraft.newIdentifier()
                    try? await source.save(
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

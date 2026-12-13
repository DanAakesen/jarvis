import Foundation

/// What an event draft holds: the open editor as it stands, including the series scope the owner chose. The record
/// key is the id of the occurrence being edited, so a draft can only ever be applied to that occurrence.
public struct JarvisEventDraftBody: Codable, Equatable, Sendable {
    public var scope: JarvisCalendarApplyScope
    public var occurrence: CalendarEventDraft
    public var occurrenceBase: CalendarEventDraft?
    public var series: CalendarEventDraft
    public var seriesBase: CalendarEventDraft?
    public var seriesLoaded: Bool
    public var repeatRule: JarvisCalendarRecurrenceDraft

    public init(scope: JarvisCalendarApplyScope, occurrence: CalendarEventDraft, occurrenceBase: CalendarEventDraft?,
                series: CalendarEventDraft, seriesBase: CalendarEventDraft?, seriesLoaded: Bool,
                repeatRule: JarvisCalendarRecurrenceDraft) {
        self.scope = scope
        self.occurrence = occurrence
        self.occurrenceBase = occurrenceBase
        self.series = series
        self.seriesBase = seriesBase
        self.seriesLoaded = seriesLoaded
        self.repeatRule = repeatRule
    }

    /// The version of the event the edit started from: the series for All, the occurrence otherwise.
    public var baseVersion: String? {
        (scope == .all ? seriesBase : occurrenceBase)?.version
    }

    public func record(idempotencyKey: String, savedAt: Date = Date()) throws -> JarvisDraftRecord {
        try JarvisDraftRecord(kind: .event, key: occurrence.id, baseVersion: baseVersion, savedAt: savedAt,
                              idempotencyKey: idempotencyKey, isNew: occurrence.isNew, body: self)
    }

    /// The title the list shows for the draft.
    public var title: String {
        let name = (scope == .all ? series : occurrence).title.trimmingCharacters(in: .whitespacesAndNewlines)
        return name.isEmpty ? "New event" : name
    }
}

extension CalendarEventDraft {
    /// The same event content, whatever the version: used to tell a save that already landed from a real change.
    func sameContent(as other: CalendarEventDraft) -> Bool {
        title == other.title && start == other.start && end == other.end && allDay == other.allDay
            && location == other.location && description == other.description && busy == other.busy
            && reminders == other.reminders && noteId == other.noteId
    }
}

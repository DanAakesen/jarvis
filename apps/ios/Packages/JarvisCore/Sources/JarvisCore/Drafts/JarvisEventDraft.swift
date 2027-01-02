import Foundation

/// Calendars reuse event ids, so an event is its calendar and its id together.
public enum JarvisCalendarIdentity {
    /// One spelling per calendar: the main one arrives as nothing, as `primary` or as its address.
    public static func calendar(_ calendarID: String?, primary: String?) -> String {
        guard let calendarID, !calendarID.isEmpty, calendarID != "primary",
              calendarID.lowercased() != primary?.lowercased() else { return "primary" }
        return calendarID
    }
}

extension JarvisDraftStore {
    /// The stored edit of this event in this calendar. It is matched by what the draft holds, so one that an older
    /// build keyed by the event id alone is used only for the calendar it was read from.
    public func eventDraft(eventID: String, calendarID: String?, primaryCalendarID: String?) -> JarvisDraftRecord? {
        let wanted = JarvisCalendarIdentity.calendar(calendarID, primary: primaryCalendarID)
        return all(.event).first { record in
            guard let body = record.body(JarvisEventDraftBody.self), body.occurrence.id == eventID else { return false }
            return JarvisCalendarIdentity.calendar(body.calendarID, primary: primaryCalendarID) == wanted
        }
    }
}

/// What an event draft holds: the open editor as it stands, including the series scope the owner chose. A draft
/// belongs to one occurrence in one calendar (`eventDraft`), so it can only ever be applied there.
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

    /// The calendar the event was read from; for a new event, where it is to go.
    public var calendarID: String? { (occurrenceBase ?? occurrence).calendarId }

    public func record(key: String? = nil, idempotencyKey: String, savedAt: Date = Date()) throws -> JarvisDraftRecord {
        try JarvisDraftRecord(kind: .event, key: key ?? occurrence.id, baseVersion: baseVersion, savedAt: savedAt,
                              idempotencyKey: idempotencyKey, isNew: occurrence.isNew, body: self)
    }

    /// The title the list shows for the draft.
    public var title: String {
        let name = (scope == .all ? series : occurrence).title.trimmingCharacters(in: .whitespacesAndNewlines)
        return name.isEmpty ? "New event" : name
    }
}

extension CalendarEventDraft {
    /// The title as the calendar stores it: both Google and iCloud writes trim it.
    var storedTitle: String { title.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// The same event content, whatever the version: used to tell a save that already landed from a real change.
    func sameContent(as other: CalendarEventDraft) -> Bool {
        storedTitle == other.storedTitle && start == other.start && end == other.end && allDay == other.allDay
            && location == other.location && description == other.description && busy == other.busy
            && reminders == other.reminders && noteId == other.noteId
    }
}

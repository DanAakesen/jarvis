import Foundation

/// The two outcomes of an unresolved calendar change: what "Keep my changes" leaves and what the calendar holds.
public struct JarvisCalendarConflictReview: Equatable, Sendable {
    public enum Field: Hashable, Sendable {
        case title, when, repeats, place, notes, showAs, reminders, workCalendar, noteLink
    }

    /// Nil for an event that does not repeat.
    public let scope: JarvisCalendarApplyScope?
    public let mine: CalendarEventDraft
    public let latest: CalendarEventDraft
    public let myRepeat: JarvisCalendarRecurrenceDraft?
    public let latestRepeat: JarvisCalendarRecurrenceDraft?

    /// Only what the choice decides. A field just the calendar changed is taken from it either way.
    public var differences: [Field] {
        var fields: [Field] = []
        if mine.storedTitle != latest.storedTitle { fields.append(.title) }
        if mine.allDay != latest.allDay || mine.start != latest.start || mine.end != latest.end { fields.append(.when) }
        if let myRepeat, let latestRepeat, !myRepeat.repeatsLike(latestRepeat) { fields.append(.repeats) }
        if mine.location != latest.location { fields.append(.place) }
        if mine.description != latest.description { fields.append(.notes) }
        if mine.busy != latest.busy { fields.append(.showAs) }
        if mine.reminders != latest.reminders { fields.append(.reminders) }
        if mine.workMirror != latest.workMirror { fields.append(.workCalendar) }
        if mine.noteId != latest.noteId { fields.append(.noteLink) }
        return fields
    }
}

private extension JarvisCalendarRecurrenceDraft {
    func repeatsLike(_ other: Self) -> Bool {
        choice == other.choice && interval == other.interval && end == other.end
            && (end != .onDate || until == other.until) && (end != .afterCount || count == other.count)
            && (choice != .weekly || Set(weekdays) == Set(other.weekdays))
    }
}

import Foundation

/// A calendar entry for the Next up list.
public struct JarvisTodayCalendarEntry: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let title: String
    public let start: Date
    public let end: Date
    public let location: String?
    public let description: String?
    public let recurrence: [String]?
    public let recurringEventId: String?
    public let timeZone: String?
    public let allDay: Bool?
    public let etag: String?
    /// The calendar the event lives on. Nil means the main calendar (an older cache, or the backend before calendars).
    public let calendarId: String?
    public let readOnly: Bool?
    /// "busy" or "free".
    public let transparency: String?
    /// Only the single-event read returns these two.
    public let reminders: JarvisCalendarReminders?
    public let noteId: String?
    /// The work calendar mirror (#2443): true when the event is or will be on the work calendar, false when it is
    /// kept off or shows as free, nil when the mirror is not set up or the event can never be mirrored.
    public let workMirror: Bool?
    /// False when the provider lets this event be edited but not deleted here.
    public let canDelete: Bool?

    public init(id: String, title: String, start: Date, end: Date, location: String? = nil,
                description: String? = nil, recurrence: [String]? = nil, recurringEventId: String? = nil,
                timeZone: String? = nil, allDay: Bool? = nil, etag: String? = nil,
                calendarId: String? = nil, readOnly: Bool? = nil, transparency: String? = nil,
                reminders: JarvisCalendarReminders? = nil, noteId: String? = nil, workMirror: Bool? = nil,
                canDelete: Bool? = nil) {
        self.id = id
        self.title = title
        self.start = start
        self.end = end
        self.location = location
        self.description = description
        self.recurrence = recurrence
        self.recurringEventId = recurringEventId
        self.timeZone = timeZone
        self.allDay = allDay
        self.etag = etag
        self.calendarId = calendarId
        self.readOnly = readOnly
        self.transparency = transparency
        self.reminders = reminders
        self.noteId = noteId
        self.workMirror = workMirror
        self.canDelete = canDelete
    }

    /// Calendars reuse event ids, so a row, a block and a drag on screen are known by calendar and id.
    public var calendarEventKey: String { (calendarId ?? "") + "\n" + id }
}

public enum JarvisTodayDataError: Error, Equatable, Sendable {
    /// No source is wired for this data. Nothing is invented in its place.
    case unavailable
    case notAuthorized
    case offline
    case failed
}

/// Where Next up reads calendar entries from. Production uses `JarvisBackendCalendarSource`; the unavailable source
/// is for builds without a backend client, where Today shows a calendar-unavailable row.
public protocol JarvisTodayCalendarSource: Sendable {
    func entries(from: Date, to: Date) async throws -> [JarvisTodayCalendarEntry]
}

public struct JarvisUnavailableCalendarSource: JarvisTodayCalendarSource {
    public init() {}
    public func entries(from: Date, to: Date) async throws -> [JarvisTodayCalendarEntry] {
        throw JarvisTodayDataError.unavailable
    }
}

/// Steps for the Today card: 24 hourly counts for the current day and a total for each of the last days.
public struct JarvisStepsSnapshot: Equatable, Sendable {
    /// Steps taken in each hour of the current day, index 0...23.
    public let hourly: [Int]
    /// Total steps for the start of each day.
    public let daily: [Date: Int]

    /// Mean cumulative counts through each hour across prior days with recorded steps.
    public let typicalCumulative: [Double]?

    public init(hourly: [Int], daily: [Date: Int], typicalCumulative: [Double]? = nil) {
        self.typicalCumulative = typicalCumulative?.count == 24 ? typicalCumulative : nil
        self.hourly = hourly.count == 24 ? hourly.map { max($0, 0) } : Array(repeating: 0, count: 24)
        self.daily = daily.mapValues { max($0, 0) }
    }

    public static let empty = JarvisStepsSnapshot(hourly: [], daily: [:])
}

/// Where steps come from. The app implements this with HealthKit, where the owner has authorised it.
public protocol JarvisTodayStepsSource: Sendable {
    func steps(now: Date, days: Int) async throws -> JarvisStepsSnapshot
}

public struct JarvisUnavailableStepsSource: JarvisTodayStepsSource {
    public init() {}
    public func steps(now: Date, days: Int) async throws -> JarvisStepsSnapshot {
        throw JarvisTodayDataError.unavailable
    }
}

public enum JarvisTodayCorrelation {
    /// Notes whose title names the calendar entry (or the entry names the note), ignoring case and accents.
    public static func notes(for entry: JarvisTodayCalendarEntry, in notes: [VaultNoteSummary]) -> [VaultNoteSummary] {
        let key = normalized(entry.title)
        guard key.count >= 3 else { return [] }
        return notes.filter {
            let title = normalized($0.title)
            return title.count >= 3 && (title.contains(key) || key.contains(title))
        }
    }

    static func normalized(_ value: String) -> String {
        value.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: Locale(identifier: "en_US_POSIX"))
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

/// Date-only task metadata stays unchanged; the caller supplies the owner's local day.
public struct JarvisTodayTaskLists: Equatable, Sendable {
    public let today: [VaultTask]
    public let upcoming: [VaultTask]

    public init(tasks: [VaultTask], today: String) {
        let groups = JarvisNotesLogic.taskGroups(tasks, today: today)
        self.today = groups.overdue + groups.today
        self.upcoming = groups.upcoming
    }

    public init(tasks: [VaultTask], now: Date, calendar: Calendar = .current) {
        self.init(tasks: tasks, today: Self.dayKey(now, calendar: calendar))
    }

    public static func dayKey(_ date: Date, calendar: Calendar = .current) -> String {
        let parts = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
    }
}

/// The next calendar entries: still running or not started, soonest first.
public enum JarvisTodayAgenda {
    public static func upcoming(_ entries: [JarvisTodayCalendarEntry], now: Date) -> [JarvisTodayCalendarEntry] {
        entries.filter { $0.end > now }.sorted { $0.start < $1.start }
    }

    public static func nextEntry(_ entries: [JarvisTodayCalendarEntry], now: Date, calendar: Calendar) -> JarvisTodayCalendarEntry? {
        upcoming(entries, now: now).first { calendar.isDate($0.start, inSameDayAs: now) }
    }
}

/// How many items a list shows before its Expand control, and what Expand reveals.
public struct JarvisTodayExpansion: Equatable, Sendable {
    public static let cap = 3
    public let visible: Int
    public let hidden: Int

    public init(total: Int, isExpanded: Bool) {
        hidden = max(total - Self.cap, 0)
        visible = isExpanded ? total : min(total, Self.cap)
    }
}

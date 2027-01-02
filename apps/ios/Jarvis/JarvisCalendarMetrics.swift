import JarvisCore
import SwiftUI

/// The Calendar's measures, from the cards ScreenPhoneCalendar, ScreenPhoneCalendarEdit and DayTimeline. Screens
/// name them here instead of writing numbers in layout calls.
enum JarvisCalendarMetrics {
    /// The day view (`JarvisCalendarDays`): one hour is 40 pt, so a half-hour event holds a line of the 11 pt
    /// title; the day scrolls.
    static let hourHeight: CGFloat = 40
    /// The hour gutter: wide enough for an hour label (`gridLabel`); it scales with the text. The all-day row has no
    /// label (#2455) and leaves the gutter empty.
    static let gutterWidth: CGFloat = 42
    /// Room above the first hour line of the day grid, so the label centred on it is never cut (#2436).
    static let gridTopInset: CGFloat = 10
    static let weekHeaderCircle: CGFloat = 26
    static let eventRadius: CGFloat = 5
    static let eventRing: CGFloat = 1
    static let eventInset: CGFloat = 1
    static let nowLineHeight: CGFloat = 1.5
    static let nowDot: CGFloat = 7
    /// The least height of an event block: one line of the title inside `blockInset`.
    static let minimumEventHeight: CGFloat = 21
    /// The text inset of every event block, on all sides (#2436).
    static let blockInset: (horizontal: CGFloat, vertical: CGFloat) = (5, 3)
    /// A block narrower than this (overlapping events side by side) keeps `narrowBlockInset` at the sides and shows
    /// its title in whole lines (`JarvisNarrowTitle`), never only an ellipsis (#2436, #2449).
    static let narrowBlockWidth: CGFloat = 40
    static let narrowBlockInset: CGFloat = 2

    /// Sideways paging (`JarvisCalendarPaging`): a drag pages only when it is this much wider than tall; it commits
    /// past this share of the width (or a fling twice as far); the next period enters one frame after the jump.
    static let pagingAxisRatio: CGFloat = 1.2
    static let pagingCommitShare: CGFloat = 0.25
    static let pagingEntryDelayMilliseconds = 16
    /// The editor box is scrolled to start at least this share of the visible height below the top, so a long event
    /// above it never leaves the box too little room.
    static let editorLeadShare: CGFloat = 0.3
    /// The least height the box's fields keep when the visible area is very small.
    static let editorMinimumFields: CGFloat = 96
    static let initialHour = 7
    static let snapMinutes = 15
    /// Hold duration before an editable timed event lifts to move or a blank slot opens creation.
    static let eventMoveHoldDuration: TimeInterval = 0.4
    /// Maximum finger drift before the hold duration that still counts as a stationary hold; tighter than UIKit's
    /// 10 pt default so small or slow vertical scroll starts fail the hold early and scroll the grid immediately.
    static let eventMoveAllowableMovement: CGFloat = 8
    /// Brief window after a hold-move ends or cancels during which a release tap does not open the event editor.
    static let eventMoveTapCooldown: TimeInterval = 0.35
    static let todayWash: Double = 0.05
    static let blockMix: Double = 0.30
    static let blockRing: Double = 0.55
    static let pastOpacity: Double = 0.5

    /// Agenda.
    static let timeColumn: CGFloat = 48
    static let colourBar: CGFloat = 3
    static let rowVertical: CGFloat = 9
    static let rowBarHeight: CGFloat = 30
    static let stripDot: CGFloat = 4
    static let stripButtonHeight: CGFloat = 60
    static let calendarDot: CGFloat = 9
    static let calendarSwatchRadius: CGFloat = 2

    /// Month.
    static let monthCellHeight: CGFloat = 66
    static let monthDayCircle: CGFloat = 22
    static let monthCellRadius: CGFloat = 8
    static let monthPills = 2

    /// The inline editor.
    static let weekdayCircle: CGFloat = 30
    static let fieldLabelWidth: CGFloat = 68
    static let chipHeight: CGFloat = 24
    static let chipHitInset: CGFloat = 4
    static let fieldRowHeight: CGFloat = 32
    static let dateChipHeight: CGFloat = 24
    static let dateChipPadding: CGFloat = 8

    static let agendaDays = 14
    /// The day view shows this many consecutive days from the selected day (#2455: seven made each column too narrow).
    /// A sideways swipe moves by the same number.
    static let spanDays = 5
    static let searchDays = 365
    static let searchDaysBefore = 90
    static let defaultEventMinutes = CalendarEventDraft.defaultMinutes
    static let creationHour = 9
}

/// The slot of the design's data colours a calendar draws with. Purple and cyan never reach the screen: the account's
/// colour is mapped to the nearest of orange, blue, red and green, and a calendar without a clear colour is grey.
enum JarvisCalendarPalette {
    static func colour(slot: Int, palette: JarvisDesignPalette) -> Color {
        switch slot {
        case 0: palette.data1
        case 1: palette.data2
        case 2: palette.data3
        case 3: palette.data5
        default: palette.inkFaint
        }
    }
}

/// Dates and times written the way the page reads them, in the app's language and the sync calendar.
struct JarvisCalendarFormat {
    let calendar: Calendar
    let language: JarvisAppLanguage

    func text(_ date: Date, _ format: Date.FormatStyle) -> String {
        var local = format
        local.locale = language.locale
        local.calendar = calendar
        local.timeZone = calendar.timeZone
        return date.formatted(local)
    }

    func time(_ date: Date) -> String {
        JarvisTodayGreeting.timeText(date, language: language, calendar: calendar)
    }

    func weekdayShort(_ date: Date) -> String { text(date, .dateTime.weekday(.abbreviated)) }
    func dayNumber(_ date: Date) -> String { text(date, .dateTime.day()) }
    func monthName(_ date: Date) -> String { text(date, .dateTime.month(.wide)) }
    func year(_ date: Date) -> String { text(date, .dateTime.year()) }
    func fullDay(_ date: Date) -> String { text(date, .dateTime.weekday(.wide).day().month(.wide)) }
    func weekdayAndDay(_ date: Date) -> String { text(date, .dateTime.weekday(.wide).day()) }
    func dayMonthYear(_ date: Date) -> String { text(date, .dateTime.weekday(.abbreviated).day().month(.abbreviated)) }

    func reminder(_ minutes: Int) -> String {
        switch minutes {
        case 0: return "At the start"
        case 1..<60: return "\(minutes) min before"
        case 60..<1_440: return minutes % 60 == 0 ? "\(minutes / 60) h before" : "\(minutes) min before"
        case 1_440..<10_080 where minutes % 1_440 == 0: return minutes / 1_440 == 1 ? "1 day before" : "\(minutes / 1_440) days before"
        default:
            let weeks = minutes / 10_080
            return minutes % 10_080 == 0 ? (weeks == 1 ? "1 week before" : "\(weeks) weeks before") : "\(minutes / 60) h before"
        }
    }

    /// Weeks run Monday to Sunday and are numbered the ISO way, as the design draws them.
    private var weekCalendar: Calendar {
        var weeks = calendar
        weeks.firstWeekday = 2
        weeks.minimumDaysInFirstWeek = 4
        return weeks
    }

    func weekNumber(_ date: Date) -> Int { weekCalendar.component(.weekOfYear, from: date) }

    func startOfDay(_ date: Date) -> Date { calendar.startOfDay(for: date) }

    func addDays(_ days: Int, to date: Date) -> Date {
        calendar.date(byAdding: .day, value: days, to: date) ?? date
    }

    func isSameDay(_ first: Date, _ second: Date) -> Bool { calendar.isDate(first, inSameDayAs: second) }

    func weekStart(_ date: Date) -> Date {
        weekCalendar.dateInterval(of: .weekOfYear, for: date)?.start ?? startOfDay(date)
    }

    /// `count` consecutive days from `date`'s day.
    func days(_ count: Int, from date: Date) -> [Date] {
        let first = startOfDay(date)
        return (0..<max(0, count)).map { addDays($0, to: first) }
    }

    /// "Week 50", or "Week 50–51" when the days reach into the next week.
    func weekLabel(_ days: [Date]) -> String {
        guard let first = days.first, let last = days.last else { return "" }
        let start = weekNumber(first), end = weekNumber(last)
        return start == end ? "Week \(start)" : "Week \(start)–\(end)"
    }

    func weekDays(of date: Date) -> [Date] {
        let first = weekStart(date)
        return (0..<7).map { addDays($0, to: first) }
    }

    /// The days a month grid shows: whole weeks from the one holding the 1st to the one holding the last day.
    func monthGrid(of date: Date) -> [Date] {
        guard let month = calendar.dateInterval(of: .month, for: date) else { return weekDays(of: date) }
        let first = weekStart(month.start)
        let last = weekStart(month.end.addingTimeInterval(-1))
        let weeks = (calendar.dateComponents([.day], from: first, to: last).day ?? 0) / 7 + 1
        return (0..<(weeks * 7)).map { addDays($0, to: first) }
    }

    func isInMonth(_ day: Date, of date: Date) -> Bool {
        calendar.isDate(day, equalTo: date, toGranularity: .month)
    }

    /// Fractional hours since midnight.
    func clock(_ date: Date) -> CGFloat {
        CGFloat(calendar.component(.hour, from: date)) + CGFloat(calendar.component(.minute, from: date)) / 60
    }

    func dateSetting(day: Date, minutes: Int) -> Date {
        calendar.date(byAdding: .minute, value: minutes, to: startOfDay(day)) ?? day
    }

    /// "25 min", "1 h 30 min", "2 days".
    func duration(_ entry: JarvisTodayCalendarEntry) -> String {
        if entry.allDay == true {
            let days = max(1, calendar.dateComponents([.day], from: entry.start, to: entry.end).day ?? 1)
            return days == 1 ? "All day" : "\(days) days"
        }
        let minutes = max(1, Int(entry.end.timeIntervalSince(entry.start) / 60))
        if minutes < 60 { return "\(minutes) min" }
        let hours = minutes / 60, rest = minutes % 60
        return rest == 0 ? "\(hours) h" : "\(hours) h \(rest) min"
    }

    /// How far off an event starts: "in 3 h 19 min".
    func untilText(from now: Date, to start: Date) -> String {
        let minutes = max(0, Int(start.timeIntervalSince(now) / 60))
        if minutes < 1 { return "now" }
        if minutes < 60 { return "in \(minutes) min" }
        let hours = minutes / 60, rest = minutes % 60
        return rest == 0 ? "in \(hours) h" : "in \(hours) h \(rest) min"
    }
}

extension JarvisTodayCalendarEntry {
    /// Whether the event touches the given day. All-day ends are exclusive.
    func covers(_ day: Date, calendar: Calendar) -> Bool {
        guard let range = calendar.dateInterval(of: .day, for: day) else { return false }
        if allDay == true { return start < range.end && end > range.start }
        return start < range.end && (end > range.start || start == range.start)
    }

    var isAllDay: Bool { allDay == true }
    var isRepeating: Bool { recurringEventId != nil || recurrence?.isEmpty == false }
}

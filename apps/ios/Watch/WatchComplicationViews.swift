import JarvisCore
import SwiftUI
import WidgetKit

// What the complications read: the snapshots the Watch app saved in the App Group. A complication never calls the
// network. The widget extension and the Watch app compile this file; the app uses it in its DEBUG previews.

struct WatchEntry: TimelineEntry {
    var date: Date
    var health: WatchHealthSnapshot?
    var dashboard: WatchDashboardSnapshot? = nil
    /// Read by the widget when its timeline was made; dropped once it is old.
    var battery: WatchBatteryReading? = nil
}

enum WatchComplicationKind {
    // Kinds kept from the earlier complications, so a placed one updates where it stands.
    static let today = "jarvis.watch.health"
    static let tasks = "jarvis.watch.tasks"
    static let dictate = "jarvis.watch.dictate"
    static let fat = "jarvis.watch.body-fat"
    static let talk = "jarvis.watch.voice"
    static let logLift = "jarvis.watch.logLift"
    static let briefing = "jarvis.watch.home"
    static let date = "jarvis.watch.date"
    static let weight = "jarvis.watch.weight"
    static let lean = "jarvis.watch.lean"
    static let nextTask = "jarvis.watch.next-task"
    static let healthCard = "jarvis.watch.health-card"
}

extension WatchEntry {
    /// The dashboard's time zone decides what "today" is for the calendar; the Watch's own when there is none.
    var calendar: Calendar { WatchDay.calendar(timeZoneID: dashboard?.timeZoneID) }

    /// Yesterday's numbers are not today's: before the first reading of the day a health value is unavailable.
    var todayHealth: WatchHealthSnapshot? {
        health.flatMap { WatchDay.isSameDay(date, $0.dayStart, timeZoneID: dashboard?.timeZoneID) ? $0 : nil }
    }

    var todayDashboard: WatchDashboardSnapshot? {
        dashboard.flatMap { WatchDay.isSameDay(date, $0.dayStart, timeZoneID: dashboard?.timeZoneID) ? $0 : nil }
    }

    var taskRing: WatchTaskRing? { WatchTaskRing(summary: health?.taskSummary, now: date) }

    /// Counts not read from the iPhone for two hours are drawn dimmed.
    var countsAreOld: Bool {
        guard let read = health?.newestReadAt ?? health?.generatedAt else { return false }
        return date.timeIntervalSince(read) >= 7_200
    }

    var freshBattery: WatchBatteryReading? { battery.flatMap { $0.isFresh(at: date) ? $0 : nil } }
}

enum WatchDashboardFormatting {
    static func day(_ value: String) -> Date? {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter.date(from: String(value.prefix(10)))
    }
    /// "Dec 11" for a `yyyy-MM-dd` day; any other text is shown unchanged.
    static func dayLabel(_ value: String) -> String {
        day(value)?.formatted(.dateTime.month(.abbreviated).day()) ?? value
    }
    static func percentage(_ value: Double) -> String {
        value.formatted(.number.precision(.fractionLength(1))) + "%"
    }
}

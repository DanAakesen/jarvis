import Foundation

/// What "today" means on the Watch's glanceable surfaces: the day of the paired iPhone's dashboard snapshot, in its
/// time zone, so a complication changes over at the same midnight as the data it shows.
public enum WatchDay {
    /// The snapshot's time zone, or the Watch's own when none is known.
    public static func calendar(timeZoneID: String?) -> Calendar {
        var calendar = Calendar.current
        if let timeZoneID, let timeZone = TimeZone(identifier: timeZoneID) { calendar.timeZone = timeZone }
        return calendar
    }

    public static func isSameDay(_ first: Date, _ second: Date, timeZoneID: String?) -> Bool {
        calendar(timeZoneID: timeZoneID).isDate(first, inSameDayAs: second)
    }

    /// The first midnight after `date`: from then on yesterday's numbers must not show.
    public static func nextMidnight(after date: Date, timeZoneID: String?) -> Date {
        let calendar = calendar(timeZoneID: timeZoneID)
        return calendar.date(byAdding: .day, value: 1, to: calendar.startOfDay(for: date)) ?? date.addingTimeInterval(86_400)
    }
}

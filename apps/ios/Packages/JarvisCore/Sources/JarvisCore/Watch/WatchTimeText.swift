import Foundation

/// How long until an event and how long it lasts, as the Watch says it.
public enum WatchTimeText {
    /// "in 12 min", "in 3 h 19", "in 2 h", or "Now" once the event has started.
    public static func until(from now: Date, to start: Date) -> String {
        guard start > now else { return "Now" }
        let minutes = Int((start.timeIntervalSince(now) / 60).rounded(.up))
        return minutes < 60 ? "in \(minutes) min" : "in \(hours(minutes))"
    }

    /// "45 min", "1 h", "1 h 30". Nil for an all-day entry, which is never counted in hours ("240 h" for a ten-day
    /// trip).
    public static func duration(of entry: JarvisTodayCalendarEntry) -> String? {
        guard entry.allDay != true else { return nil }
        let minutes = max(0, Int((entry.end.timeIntervalSince(entry.start) / 60).rounded()))
        return minutes < 60 ? "\(minutes) min" : hours(minutes)
    }

    private static func hours(_ minutes: Int) -> String {
        minutes % 60 == 0 ? "\(minutes / 60) h" : "\(minutes / 60) h \(minutes % 60)"
    }
}

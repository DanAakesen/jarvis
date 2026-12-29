import Foundation

/// What the Watch Home's first screen says, worked out from the dashboard the iPhone sends: the next event, how long
/// until it, the rest of today, and what is late. Pure values so the wording is testable without a screen. Nothing
/// here is invented: a part the snapshot does not carry stays nil or empty and the screen leaves it out.
public struct WatchHomeSummary: Equatable, Sendable {
    /// The event that is on now or starts next. Nil when nothing is left or the agenda is not in the snapshot.
    public let next: JarvisTodayCalendarEntry?
    /// The events after `next`, in order.
    public let later: [JarvisTodayCalendarEntry]
    /// The tasks the snapshot's preview carries.
    public let tasks: [VaultTask]
    /// All tasks due today or earlier, as the iPhone counted them.
    public let taskTotal: Int
    /// Tasks in the preview that are due before today.
    public let lateCount: Int
    /// True when more tasks exist than the preview lists, so `lateCount` may be higher.
    public let lateCountIsLowerBound: Bool

    public init(dashboard: WatchDashboardSnapshot?, now: Date, calendar: Calendar = .current) {
        let events = JarvisTodayAgenda.upcoming(dashboard?.agenda ?? [], now: now)
        next = events.first
        later = Array(events.dropFirst())
        let preview = dashboard?.todayTasks?.tasks ?? []
        let total = dashboard?.todayTasks?.totalCount ?? 0
        let today = JarvisTodayTaskLists.dayKey(now, calendar: calendar)
        tasks = preview
        taskTotal = total
        lateCount = preview.filter { task in
            guard !task.done, let due = task.dueDate else { return false }
            return due < today
        }.count
        lateCountIsLowerBound = total > preview.count
    }

    /// "in 12 min", "in 3 h 19", "in 2 h", or "Now" once the event has started.
    public static func untilText(from now: Date, to start: Date) -> String {
        guard start > now else { return "Now" }
        let minutes = Int((start.timeIntervalSince(now) / 60).rounded(.up))
        return minutes < 60 ? "in \(minutes) min" : "in \(hoursText(minutes))"
    }

    /// "45 min", "1 h", "1 h 30".
    public static func durationText(from start: Date, to end: Date) -> String {
        let minutes = max(0, Int((end.timeIntervalSince(start) / 60).rounded()))
        return minutes < 60 ? "\(minutes) min" : hoursText(minutes)
    }

    /// Nil for an all-day entry, which is never counted in hours ("240 h" for a ten-day trip).
    public static func durationText(for entry: JarvisTodayCalendarEntry) -> String? {
        entry.allDay == true ? nil : durationText(from: entry.start, to: entry.end)
    }

    /// "1 task late", "2 tasks late", "2+ tasks late" when the preview may not list them all. Nil when none is late.
    public static func lateText(count: Int, isLowerBound: Bool) -> String? {
        guard count > 0 else { return nil }
        if count == 1 && !isLowerBound { return "1 task late" }
        return "\(count)\(isLowerBound ? "+" : "") tasks late"
    }

    /// Minutes of counted training (gym and runs) in the 7 days up to `now`, from the iPhone's workout rows
    /// (`workout_type`, `start_at` or `workout_date`, `duration_seconds`). Nil when no counted workout in range has a
    /// duration, so the card shows no total rather than 0.
    public static func trainingMinutes(_ rows: [[String: JSONValue]], now: Date, calendar: Calendar = .current) -> Int? {
        let since = now.addingTimeInterval(-7 * 24 * 3600)
        var seconds = 0.0
        var found = false
        for row in rows {
            guard JarvisHealthLogic.workoutKind(row: row).isCountedWorkout,
                  case .number(let duration)? = row["duration_seconds"], duration.isFinite, duration > 0,
                  let date = workoutDate(row, calendar: calendar),
                  date >= since, date <= now.addingTimeInterval(60) else { continue }
            seconds += duration
            found = true
        }
        return found ? Int((seconds / 60).rounded()) : nil
    }

    private static func hoursText(_ minutes: Int) -> String {
        minutes % 60 == 0 ? "\(minutes / 60) h" : "\(minutes / 60) h \(minutes % 60)"
    }

    private static func workoutDate(_ row: [String: JSONValue], calendar: Calendar) -> Date? {
        if case .string(let stamp)? = row["start_at"], let instant = WatchDashboardDates.instant(stamp) { return instant }
        guard case .string(let day)? = row["workout_date"], let key = JarvisHealthLogic.day(day) else { return nil }
        let parts = key.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return nil }
        return calendar.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2], hour: 12))
    }
}

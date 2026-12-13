import Foundation

/// What the Today card on Home shows (#2441): the next timed event and at most three dated rows of open tasks, built
/// only from the calendar entries and open tasks the app already loaded. Pure, so the card recomputes it every minute
/// without a fetch.
public struct JarvisHomeTodayCard: Equatable, Sendable {
    /// The event the card shows large: the next timed event of today (or the one running now), else the first timed
    /// event tomorrow. All-day events are never "next up".
    public struct NextUp: Equatable, Sendable {
        public let entry: JarvisTodayCalendarEntry
        public let isTomorrow: Bool
        public let isInProgress: Bool
        /// Whole minutes until the start, rounded up; 0 while the event runs.
        public let minutesUntilStart: Int
    }

    /// One line of the list: every open task due on one date, or every overdue task. All-day calendar events are not
    /// deadlines and never make a row (recurring all-day markers would take one every week).
    public struct DatedRow: Equatable, Identifiable, Sendable {
        public enum Day: Equatable, Sendable {
            case overdue
            /// The owner's local day, "yyyy-MM-dd".
            case day(String)
        }

        public let day: Day
        /// The task the row names first (high priority, then earliest time), then the rest.
        public let tasks: [VaultTask]
        /// True on the first dated (not overdue) row: the nearest date takes the accent.
        public let isNearest: Bool

        public var id: String {
            switch day {
            case .overdue: "overdue"
            case .day(let key): "day." + key
            }
        }

        public var count: Int { tasks.count }
        public var title: String { tasks.first?.text ?? "" }
        /// The earliest due time among the tasks, if any has one.
        public var time: String? { tasks.compactMap(JarvisHomeTodayCard.time).min() }
        public var isHighPriority: Bool { tasks.contains { $0.priority == .high } }
    }

    public static let maximumRows = 3

    public let nextUp: NextUp?
    public let rows: [DatedRow]
    /// Tasks in the rows that did not fit. When it is above zero the card ends with an "N more" row that opens Tasks,
    /// and `rows` holds one row fewer than the maximum so the card still has at most three lines.
    public let moreCount: Int

    public init(entries: [JarvisTodayCalendarEntry], tasks: [VaultTask], now: Date, calendar: Calendar) {
        nextUp = Self.nextUp(entries, now: now, calendar: calendar)
        let groups = Self.groups(tasks: tasks, now: now, calendar: calendar)
        if groups.count > Self.maximumRows {
            let shown = Self.maximumRows - 1
            rows = Array(groups.prefix(shown))
            moreCount = groups.dropFirst(shown).reduce(0) { $0 + $1.count }
        } else {
            rows = groups
            moreCount = 0
        }
    }

    /// "25 min" under an hour, "1 h 05" from an hour.
    public static func countdownText(minutes: Int) -> String {
        let total = max(0, minutes)
        guard total >= 60 else { return "\(total) min" }
        return String(format: "%d h %02d", total / 60, total % 60)
    }

    /// The start of a "yyyy-MM-dd" day in the calendar's time zone, for formatting a row's short date.
    public static func date(forDay key: String, calendar: Calendar) -> Date? {
        let parts = key.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return nil }
        return calendar.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2]))
    }

    static func nextUp(_ entries: [JarvisTodayCalendarEntry], now: Date, calendar: Calendar) -> NextUp? {
        let today = calendar.startOfDay(for: now)
        guard let tomorrow = calendar.date(byAdding: .day, value: 1, to: today),
              let dayAfter = calendar.date(byAdding: .day, value: 2, to: today) else { return nil }
        let timed = entries.filter { $0.allDay != true }
            .sorted { ($0.start, $0.end, $0.id) < ($1.start, $1.end, $1.id) }
        if let entry = timed.first(where: { $0.end > now && $0.start < tomorrow }) {
            return NextUp(entry: entry, isTomorrow: false, isInProgress: entry.start <= now,
                          minutesUntilStart: minutes(from: now, to: entry.start))
        }
        guard let entry = timed.first(where: { $0.start >= tomorrow && $0.start < dayAfter }) else { return nil }
        return NextUp(entry: entry, isTomorrow: true, isInProgress: false,
                      minutesUntilStart: minutes(from: now, to: entry.start))
    }

    static func groups(tasks: [VaultTask], now: Date, calendar: Calendar) -> [DatedRow] {
        let todayKey = JarvisTodayTaskLists.dayKey(now, calendar: calendar)
        var overdue: [VaultTask] = []
        var byDay: [String: [VaultTask]] = [:]
        for task in tasks where !task.done {
            guard let day = task.dueDate, !day.isEmpty else { continue }
            if day < todayKey { overdue.append(task) } else { byDay[day, default: []].append(task) }
        }
        var rows: [DatedRow] = []
        if !overdue.isEmpty {
            rows.append(DatedRow(day: .overdue, tasks: overdue.sorted(by: Self.isOrderedBefore), isNearest: false))
        }
        for (index, day) in byDay.keys.sorted().enumerated() {
            let tasks = (byDay[day] ?? []).sorted(by: Self.isOrderedBefore)
            rows.append(DatedRow(day: .day(day), tasks: tasks, isNearest: index == 0))
        }
        return rows
    }

    /// "HH:mm" when the task is due at a time.
    static func time(_ task: VaultTask) -> String? {
        guard let time = task.dueTime, time.count >= 5 else { return nil }
        return String(time.prefix(5))
    }

    /// High priority first, then the oldest date, the earliest time and the title.
    static func isOrderedBefore(_ first: VaultTask, _ second: VaultTask) -> Bool {
        func key(_ task: VaultTask) -> (Int, String, String, String) {
            (task.priority == .high ? 0 : 1, task.dueDate ?? "", time(task) ?? "99:99", task.text)
        }
        return key(first) < key(second)
    }

    private static func minutes(from now: Date, to start: Date) -> Int {
        max(0, Int((start.timeIntervalSince(now) / 60).rounded(.up)))
    }
}

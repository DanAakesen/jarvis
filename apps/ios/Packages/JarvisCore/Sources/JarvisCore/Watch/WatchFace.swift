import Foundation

// What the Watch face complications and Smart Stack cards show, worked out from what the iPhone already sent. Pure
// values, so the rules are testable without a screen. Nothing is invented: missing data stays nil.

/// `GET /vault/tasks/today-summary`: counts for the owner's local day named by `date`.
public struct JarvisTaskTodaySummary: Codable, Equatable, Sendable {
    public let date: String
    public let dueToday: Int
    public let overdue: Int
    public let completedToday: Int

    public init?(date: String, dueToday: Int, overdue: Int, completedToday: Int) {
        let (left, leftOverflowed) = dueToday.addingReportingOverflow(overdue)
        guard JarvisHealthDays.date(date).map(JarvisHealthDays.string) == date,
              [dueToday, overdue, completedToday].allSatisfy({ $0 >= 0 }), !leftOverflowed,
              !left.addingReportingOverflow(completedToday).overflow else { return nil }
        self.date = date; self.dueToday = dueToday; self.overdue = overdue; self.completedToday = completedToday
    }

    private enum CodingKeys: String, CodingKey { case date, dueToday, overdue, completedToday }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        guard let summary = Self(date: try values.decode(String.self, forKey: .date),
                                 dueToday: try values.decode(Int.self, forKey: .dueToday),
                                 overdue: try values.decode(Int.self, forKey: .overdue),
                                 completedToday: try values.decode(Int.self, forKey: .completedToday)) else {
            throw DecodingError.dataCorrupted(.init(codingPath: values.codingPath, debugDescription: "Invalid task summary"))
        }
        self = summary
    }
}

/// The task ring: one segment per task done today, late or due today.
public struct WatchTaskRing: Equatable, Sendable {
    /// More than this do not read as segments, so the ring is drawn continuous.
    public static let maximumSegments = 12
    public let done: Int
    public let late: Int
    public let open: Int

    public var total: Int { done + late + open }
    public var left: Int { late + open }
    public var isSegmented: Bool { total <= Self.maximumSegments }
    public var isAllDone: Bool { total > 0 && left == 0 }

    /// Nil when there is no summary for today, in the owner's (Copenhagen) day the server counts in.
    public init?(summary: JarvisTaskTodaySummary?, now: Date, calendar: Calendar = JarvisInsightsDates.calendar) {
        guard let summary, summary.date == JarvisTodayTaskLists.dayKey(now, calendar: calendar) else { return nil }
        done = summary.completedToday; late = summary.overdue; open = summary.dueToday
    }
}

/// A timed event of today, for the date ring.
public struct WatchDayEvent: Codable, Equatable, Sendable {
    public let start: Date
    public let end: Date

    public init(start: Date, end: Date) {
        self.start = start; self.end = end
    }

    /// Today's timed events. All-day ones are not on the ring; at most 24 keeps the Watch copy small.
    public static func today(_ entries: [JarvisTodayCalendarEntry], dayStart: Date,
                             calendar: Calendar = .current) -> [WatchDayEvent] {
        guard let dayEnd = calendar.date(byAdding: .day, value: 1, to: dayStart) else { return [] }
        return entries.filter { $0.allDay != true && $0.end > dayStart && $0.start < dayEnd }
            .sorted { $0.start < $1.start }.prefix(24).map { WatchDayEvent(start: $0.start, end: $0.end) }
    }
}

/// The date ring: today's timed events placed on 07:00 to 23:00, with a mark for now.
public struct WatchDayRing: Equatable, Sendable {
    public static let firstHour = 7
    public static let lastHour = 23

    public struct Arc: Equatable, Sendable {
        /// Zero is 07:00 and one is 23:00.
        public let start: Double
        public let end: Double
        public let isNext: Bool
    }

    public let arcs: [Arc]
    /// Nil outside 07:00 to 23:00.
    public let now: Double?

    public init(events: [WatchDayEvent], now: Date, calendar: Calendar = .current) {
        guard let from = calendar.date(bySettingHour: Self.firstHour, minute: 0, second: 0, of: now),
              let to = calendar.date(bySettingHour: Self.lastHour, minute: 0, second: 0, of: now), to > from else {
            arcs = []; self.now = nil
            return
        }
        let span = to.timeIntervalSince(from)
        func position(_ date: Date) -> Double { min(1, max(0, date.timeIntervalSince(from) / span)) }
        let next = events.filter { $0.end > now }.min { $0.start < $1.start }
        arcs = events.compactMap { event in
            let start = position(event.start), end = position(event.end)
            return end > start ? Arc(start: start, end: end, isNext: event == next) : nil
        }
        self.now = now >= from && now <= to ? position(now) : nil
    }
}

/// The next event of the middle rectangle. An all-day event never counts down.
public struct WatchNextEvent: Equatable, Sendable {
    public enum Timing: Equatable, Sendable { case now, upcoming, allDayToday, laterDay, laterAllDay }

    public let entry: JarvisTodayCalendarEntry
    public let timing: Timing

    /// A timed event that runs now or is still to come today, else today's all-day event, else the next later one.
    public init?(agenda: [JarvisTodayCalendarEntry], now: Date, calendar: Calendar = .current) {
        let upcoming = JarvisTodayAgenda.upcoming(agenda, now: now)
        if let timed = upcoming.first(where: {
            $0.allDay != true && ($0.start <= now || calendar.isDate($0.start, inSameDayAs: now))
        }) {
            entry = timed; timing = timed.start <= now ? .now : .upcoming
        } else if let allDay = upcoming.first(where: { $0.allDay == true && $0.start <= now }) {
            entry = allDay; timing = .allDayToday
        } else if let later = upcoming.first {
            entry = later; timing = later.allDay == true ? .laterAllDay : .laterDay
        } else {
            return nil
        }
    }
}

/// Today's step goal: the daily target, raised to the week's catch-up amount when the week is behind.
public struct WatchStepGoal: Equatable, Sendable {
    public let target: Int
    public let today: Int

    public init?(target: Int?, weekSteps: [String: Int]?, now: Date, calendar: Calendar = .current) {
        guard let target, target > 0 else { return nil }
        self.target = target
        let day = JarvisTodayTaskLists.dayKey(now, calendar: calendar)
        let week = weekSteps.flatMap {
            JarvisWeekCatchUp(values: $0.mapValues(Double.init), today: day, weeklyTarget: Double(target) * 7)
        }
        today = max(target, Int((week?.neededPerDay ?? 0).rounded(.up)))
    }

    public func toGo(_ steps: Int) -> Int { max(0, today - steps) }
    public func fraction(_ steps: Int) -> Double { min(1, Double(max(0, steps)) / Double(today)) }
    /// Where the plain target sits on the bar to today's goal.
    public var tick: Double { Double(target) / Double(today) }
}

/// The Watch's battery as read for a complication. An old reading is dropped, never shown.
public struct WatchBatteryReading: Equatable, Sendable {
    public static let freshness: TimeInterval = 1_800
    /// Charging moves fast, so the reading ages out sooner.
    public static let chargingFreshness: TimeInterval = 300
    public static let lowPercent = 20

    public let percent: Int
    public let isCharging: Bool
    public let measuredAt: Date

    /// Nil when the system does not know the level (-1).
    public init?(level: Float, isCharging: Bool, measuredAt: Date) {
        guard level.isFinite, level >= 0 else { return nil }
        percent = Int((min(1, level) * 100).rounded())
        self.isCharging = isCharging
        self.measuredAt = measuredAt
    }

    public var expiresAt: Date { measuredAt.addingTimeInterval(isCharging ? Self.chargingFreshness : Self.freshness) }
    public func isFresh(at date: Date) -> Bool { date >= measuredAt && date < expiresAt }
    public var isLow: Bool { percent < Self.lowPercent }
}

/// The latest weight, body fat or lean mass with its 30-day line, from the iPhone's widget composition.
public struct WatchBodySparkline: Equatable, Sendable {
    /// The iPhone's read is dimmed after a day and a half and dropped after a week.
    public static let dimAfter: TimeInterval = 36 * 3600
    public static let hideAfter: TimeInterval = 7 * 86_400

    public struct Point: Equatable, Sendable {
        public let x: Double
        public let y: Double
    }

    public let latest: Double
    /// In a unit square, oldest first; y zero is the lowest value of the window.
    public let points: [Point]
    public let isStale: Bool

    public init?(_ values: [JarvisWidgetComposition.Point]?, generatedAt: Date?, now: Date) {
        guard let values, let generatedAt, now.timeIntervalSince(generatedAt) < Self.hideAfter else { return nil }
        let sorted = values.filter { $0.value.isFinite && $0.value > 0 }.sorted { $0.day < $1.day }
        guard let first = sorted.first, let last = sorted.last else { return nil }
        latest = last.value
        let low = sorted.map(\.value).min() ?? last.value
        let range = (sorted.map(\.value).max() ?? last.value) - low
        let days = last.day - first.day
        points = sorted.map {
            Point(x: days > 0 ? Double($0.day - first.day) / Double(days) : 0.5,
                  y: range > 0 ? ($0.value - low) / range : 0.5)
        }
        isStale = now.timeIntervalSince(generatedAt) >= Self.dimAfter
    }
}

/// The reading time the iPhone Home card gives the same message before it counts as seen.
public extension WatchHomeMessage {
    var readingTime: TimeInterval {
        JarvisHomeBriefingSelection.dwell(for: JarvisHomeBriefingItem(
            id: ref.id, revision: ref.revision, headline: headline, body: body ?? "", highlights: highlights,
            expiresAt: expiresAt))
    }
}

/// Dan's own notes, without the files that instruct coding agents.
public enum WatchNoteFilter {
    private static let agentFiles: Set<String> = [
        "agents.md", "claude.md", "gemini.md", "copilot-instructions.md", "skill.md",
    ]

    public static func isOwn(_ note: VaultNoteSummary) -> Bool {
        let parts = note.path.lowercased().split(separator: "/").map(String.init)
        guard let name = parts.last else { return false }
        return !agentFiles.contains(name) && !parts.contains { $0.hasPrefix(".") }
    }
}

/// Hands a link from the Watch's Talk control to the app. An open intent runs in the app and gives no URL to
/// `onOpenURL`; a link delivered before the app listens (a cold start) is kept, and only the latest one.
@MainActor
public final class WatchLinkInbox {
    public static let shared = WatchLinkInbox()

    private var pending: WatchAppLink?

    public var handler: ((WatchAppLink) -> Void)? {
        didSet {
            guard let handler, let pending else { return }
            self.pending = nil
            handler(pending)
        }
    }

    public init() {}

    public func deliver(_ link: WatchAppLink) {
        if let handler { handler(link) } else { pending = link }
    }
}

import Foundation

/// Where an area stands this week against a goal the server holds. Without a goal there is no pace, so callers get
/// nil and show no status at all.
public enum JarvisHealthPace: Equatable, Sendable {
    /// The goal is met.
    case reached
    case onPace
    /// Short of where the week should be by now, by this amount in the area's own unit.
    case behind(Double)
    /// Nothing recorded, so there is nothing to judge.
    case notLogged

    /// Pace for a weekly total: finished days should hold their share of the target. Today is not counted as owed,
    /// so the first day of the week is never behind. nil when there is no target.
    public static func weekly(done: Double, target: Double?, dayNumber: Int, hasData: Bool) -> Self? {
        guard let target, target.isFinite, target > 0, (1...7).contains(dayNumber) else { return nil }
        guard hasData else { return .notLogged }
        if done >= target { return .reached }
        let owed = target * Double(dayNumber - 1) / 7
        return done >= owed ? .onPace : .behind(owed - done)
    }
}

/// The calendar week in progress (Monday first), in the `yyyy-MM-dd` grain of every Health read.
public enum JarvisHealthWeek {
    /// 1 on Monday to 7 on Sunday.
    public static func dayNumber(_ today: String) -> Int? {
        JarvisHealthDays.weekday(today).map { $0 + 1 }
    }

    /// Monday to Sunday of the week holding `today`.
    public static func days(of today: String) -> [String] {
        guard let start = JarvisHealthDays.weekStart(of: today) else { return [] }
        return (0..<7).compactMap { JarvisHealthDays.adding($0, to: start) }
    }

    /// Days of this week up to today that appear in `logged`, and how many days have begun.
    public static func loggedDays(_ logged: Set<String>, today: String) -> (logged: Int, of: Int) {
        let begun = days(of: today).filter { $0 <= today }
        return (begun.filter(logged.contains).count, begun.count)
    }
}

/// A body reading on its way to a goal, from recorded readings only: the newest value, the change over the window, the
/// weekly rate (least squares over the window) and, with a goal, the weeks left at that rate.
public struct JarvisGoalPace: Equatable, Sendable {
    public struct Reading: Equatable, Sendable {
        public let day: String
        public let value: Double

        public init(day: String, value: Double) {
            self.day = day
            self.value = value
        }
    }

    public let latest: Reading
    public let first: Reading
    /// Latest minus first; 0 with a single reading.
    public let change: Double
    /// Change per week; nil with fewer than two readings or less than a week between them.
    public let weeklyRate: Double?
    public let goal: Double?
    public let isReached: Bool
    /// Weeks left at the current rate; nil without a goal or when the rate does not lead to it, 0 once reached.
    public let weeksToGoal: Double?
    public let daysSinceReading: Int
    /// The newest reading is older than the allowed age, so the card says how old it is.
    public let isStale: Bool

    /// nil when there is no reading.
    public init?(readings: [Reading], goal: Double?, today: String, staleAfterDays: Int = 7) {
        let ordered = readings.filter { $0.value.isFinite && $0.day <= today }.sorted { $0.day < $1.day }
        guard let first = ordered.first, let latest = ordered.last else { return nil }
        self.first = first
        self.latest = latest
        change = latest.value - first.value
        let age = JarvisHealthDays.daysBetween(latest.day, today) ?? 0
        daysSinceReading = max(0, age)
        isStale = daysSinceReading > staleAfterDays
        weeklyRate = Self.slopePerWeek(ordered)
        let target = goal.flatMap { $0.isFinite ? $0 : nil }
        self.goal = target
        guard let target else {
            isReached = false
            weeksToGoal = nil
            return
        }
        // The goal's side is fixed by where the window started: a loss goal is below the first reading.
        let losing = target < first.value
        let reached = losing ? latest.value <= target : latest.value >= target
        isReached = reached
        if reached {
            weeksToGoal = 0
        } else if let rate = weeklyRate, losing ? rate < 0 : rate > 0 {
            weeksToGoal = abs(target - latest.value) / abs(rate)
        } else {
            weeksToGoal = nil
        }
    }

    /// nil without a goal. A stale reading or a rate that does not lead to the goal is behind, by the distance left.
    public var pace: JarvisHealthPace? {
        guard let goal else { return nil }
        if isReached { return .reached }
        if isStale || weeksToGoal == nil { return .behind(abs(goal - latest.value)) }
        return .onPace
    }

    private static func slopePerWeek(_ readings: [Reading]) -> Double? {
        guard let start = readings.first?.day, let end = readings.last?.day,
              let span = JarvisHealthDays.daysBetween(start, end), span >= 7 else { return nil }
        let points = readings.compactMap { reading -> (Double, Double)? in
            JarvisHealthDays.daysBetween(start, reading.day).map { (Double($0), reading.value) }
        }
        let count = Double(points.count)
        let meanX = points.map(\.0).reduce(0, +) / count
        let meanY = points.map(\.1).reduce(0, +) / count
        let spread = points.reduce(0) { $0 + ($1.0 - meanX) * ($1.0 - meanX) }
        guard spread > 0 else { return nil }
        let slope = points.reduce(0) { $0 + ($1.0 - meanX) * ($1.1 - meanY) } / spread
        return slope * 7
    }
}

/// A position on a track: from a start to a goal, or across the recorded range when there is no goal.
public struct JarvisTrackPosition: Equatable, Sendable {
    public let leading: Double
    public let trailing: Double
    public let current: Double
    /// 0 at `leading`, 1 at `trailing`, clamped.
    public let fraction: Double

    /// From the start value to the goal; nil when they are the same.
    public static func toGoal(start: Double, current: Double, goal: Double) -> Self? {
        guard start.isFinite, current.isFinite, goal.isFinite, start != goal else { return nil }
        return Self(leading: start, trailing: goal, current: current,
                    fraction: min(1, max(0, (current - start) / (goal - start))))
    }

    /// From the lowest to the highest recorded value; nil with fewer than two different values.
    public static func range(_ values: [Double], current: Double) -> Self? {
        let known = values.filter(\.isFinite)
        guard let low = known.min(), let high = known.max(), high > low, current.isFinite else { return nil }
        return Self(leading: low, trailing: high, current: current, fraction: min(1, max(0, (current - low) / (high - low))))
    }
}

/// The nights of the week in progress, for sleep: last night, the average of the nights recorded and, with a target,
/// how far the average is from it.
public struct JarvisSleepWeek: Equatable, Sendable {
    /// Monday to Sunday; nil where no night is recorded or the night is still to come.
    public let nights: [Double?]
    public let lastNight: Double?
    public let lastNightDay: String?
    public let average: Double?
    public let loggedNights: Int
    public let target: Double?

    /// `hours` is keyed by the night's `sleep_date`.
    public init(hours: [String: Double], today: String, target: Double?) {
        let week = JarvisHealthWeek.days(of: today)
        let values = week.map { day -> Double? in
            guard day <= today, let value = hours[day], value.isFinite, value > 0 else { return nil }
            return value
        }
        nights = values
        let recorded = values.compactMap { $0 }
        loggedNights = recorded.count
        average = recorded.isEmpty ? nil : recorded.reduce(0, +) / Double(recorded.count)
        let lastIndex = values.lastIndex { $0 != nil }
        lastNight = lastIndex.flatMap { values[$0] }
        lastNightDay = lastIndex.map { week[$0] }
        self.target = target.flatMap { $0.isFinite && $0 > 0 ? $0 : nil }
    }

    /// nil without a target. Behind by how far the week's average is short of it.
    public var pace: JarvisHealthPace? {
        guard let target else { return nil }
        guard let average else { return .notLogged }
        return average >= target ? .reached : .behind(target - average)
    }
}

/// A slice of a period for a chart: one day or seven days in a row.
public struct JarvisHealthBucket: Equatable, Identifiable, Sendable {
    public let start: String
    public let end: String
    public var id: String { start }

    public init(start: String, end: String) {
        self.start = start
        self.end = end
    }

    public var dayCount: Int { (JarvisHealthDays.daysBetween(start, end) ?? 0) + 1 }

    public func contains(_ day: String) -> Bool { day >= start && day <= end }
}

public enum JarvisHealthBuckets {
    public enum Grain: Sendable { case day, week }

    /// Sum of the recorded days in the bucket; nil when none is recorded, so a gap is never a zero.
    public static func total(_ values: [String: Double], in bucket: JarvisHealthBucket) -> Double? {
        let recorded = values.filter { bucket.contains($0.key) && $0.value.isFinite }.map(\.value)
        return recorded.isEmpty ? nil : recorded.reduce(0, +)
    }

    /// Mean of the recorded days in the bucket; nil when none is recorded.
    public static func average(_ values: [String: Double], in bucket: JarvisHealthBucket) -> Double? {
        let recorded = values.filter { bucket.contains($0.key) && $0.value.isFinite }.map(\.value)
        return recorded.isEmpty ? nil : recorded.reduce(0, +) / Double(recorded.count)
    }
}

/// The span every Health tab shows: whole weeks ending today (the last 7 days, 4 weeks, 13 weeks or 52 weeks), so
/// each tab's charts, counts and averages cover the same days. Today is still running: averages and "at target"
/// counts use the finished days only, and a day counts toward "N of M days" once it has a reading.
public struct JarvisHealthWindow: Equatable, Sendable {
    public let start: String
    /// Today, the last day of the window.
    public let today: String
    /// Every day of the window, oldest first.
    public let days: [String]
    public let weekCount: Int

    /// nil for a span that is not whole weeks or a day that is not `yyyy-MM-dd`.
    public init?(weeks: Int, today: String) {
        guard weeks > 0, let first = JarvisHealthDays.adding(-(weeks * 7 - 1), to: today),
              let days = JarvisHealthDays.range(from: first, to: today), days.count == weeks * 7 else { return nil }
        start = first
        self.today = today
        self.days = days
        weekCount = weeks
    }

    public var dayCount: Int { days.count }

    /// The days that are over: every day but today.
    public var finishedDays: ArraySlice<String> { days.dropLast() }

    public func contains(_ day: String) -> Bool { day >= start && day <= today }

    /// One bucket a day, or one a week: seven days in a row, the last ending today. Every bucket is whole.
    public func buckets(_ grain: JarvisHealthBuckets.Grain) -> [JarvisHealthBucket] {
        switch grain {
        case .day:
            return days.map { JarvisHealthBucket(start: $0, end: $0) }
        case .week:
            return stride(from: 0, to: days.count, by: 7).map { JarvisHealthBucket(start: days[$0], end: days[$0 + 6]) }
        }
    }

    /// The bucket holding today is still filling up, so a chart draws it as in progress.
    public func isInProgress(_ bucket: JarvisHealthBucket) -> Bool { bucket.contains(today) }

    /// The values recorded in the window.
    public func recorded(_ values: [String: Double]) -> [String: Double] {
        values.filter { contains($0.key) && $0.value.isFinite }
    }

    /// The mean of the finished days that have a value; nil when none has. Today never pulls it down.
    public func finishedAverage(_ values: [String: Double]) -> Double? {
        finishedAverage(values, in: JarvisHealthBucket(start: start, end: today))
    }

    /// The mean of the bucket's finished days that have a value; nil when none has.
    public func finishedAverage(_ values: [String: Double], in bucket: JarvisHealthBucket) -> Double? {
        let recorded = values.filter { bucket.contains($0.key) && contains($0.key) && $0.key < today && $0.value.isFinite }
        return recorded.isEmpty ? nil : recorded.values.reduce(0, +) / Double(recorded.count)
    }

    /// The days that can be counted: the finished ones, and today once it has a value.
    public func countableDays(recorded: Set<String>) -> Int {
        finishedDays.count + (recorded.contains(today) ? 1 : 0)
    }
}

extension JarvisHealthDays {
    /// Every day from `first` to `last`, both included; nil when either is not a day or `last` is before `first`.
    public static func range(from first: String, to last: String) -> [String]? {
        guard let count = daysBetween(first, last), count >= 0, let start = date(first) else { return nil }
        return (0...count).compactMap { offset in
            Calendar.jarvisHealthUTC.date(byAdding: .day, value: offset, to: start).map(string)
        }
    }
}

extension Calendar {
    /// The calendar every Health day string is read in: Gregorian, UTC.
    static let jarvisHealthUTC: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0) ?? .current
        return calendar
    }()
}

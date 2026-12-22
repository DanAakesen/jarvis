import Foundation

/// Calendar days as `yyyy-MM-dd` strings, the grain every Health read uses. Weeks start on Monday.
public enum JarvisHealthDays {
    /// Built once: every day string of every Health read goes through it.
    private static var calendar: Calendar { .jarvisHealthUTC }

    public static func date(_ day: String) -> Date? {
        let parts = day.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return nil }
        var components = DateComponents()
        components.year = parts[0]
        components.month = parts[1]
        components.day = parts[2]
        return calendar.date(from: components)
    }

    public static func string(_ date: Date) -> String {
        let parts = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
    }

    public static func adding(_ days: Int, to day: String) -> String? {
        guard let start = date(day), let moved = calendar.date(byAdding: .day, value: days, to: start) else { return nil }
        return string(moved)
    }

    /// Monday is 0 and Sunday is 6.
    public static func weekday(_ day: String) -> Int? {
        guard let value = date(day) else { return nil }
        return (calendar.component(.weekday, from: value) + 5) % 7
    }

    public static func weekStart(of day: String) -> String? {
        guard let offset = weekday(day) else { return nil }
        return adding(-offset, to: day)
    }

    public static func daysBetween(_ first: String, _ second: String) -> Int? {
        guard let a = date(first), let b = date(second) else { return nil }
        return calendar.dateComponents([.day], from: a, to: b).day
    }
}

/// The week in progress against a weekly total, for steps: finished days are filled and each day to come shows the
/// amount it needs for the week to reach the total.
public struct JarvisWeekCatchUp: Equatable, Sendable {
    public struct Day: Equatable, Identifiable, Sendable {
        public let day: String
        /// nil when the day has no recording yet.
        public let value: Double?
        public let isToday: Bool
        public let isFuture: Bool
        public var id: String { day }
    }

    public let days: [Day]
    public let total: Double
    public let weeklyTarget: Double
    /// What each remaining day (today included) must add; 0 once the week has reached its total.
    public let neededPerDay: Double
    public let isReached: Bool

    public init?(values: [String: Double], today: String, weeklyTarget: Double) {
        guard weeklyTarget.isFinite, weeklyTarget > 0, let start = JarvisHealthDays.weekStart(of: today) else { return nil }
        var days: [Day] = []
        var beforeToday = 0.0
        var total = 0.0
        for offset in 0..<7 {
            guard let day = JarvisHealthDays.adding(offset, to: start) else { return nil }
            let isFuture = day > today
            let value = isFuture ? nil : values[day]
            if let value, value.isFinite, value >= 0 {
                total += value
                if day < today { beforeToday += value }
            }
            days.append(Day(day: day, value: value, isToday: day == today, isFuture: isFuture))
        }
        let remaining = days.filter { $0.day >= today }.count
        self.days = days
        self.total = total
        self.weeklyTarget = weeklyTarget
        isReached = total >= weeklyTarget
        neededPerDay = remaining > 0 && !isReached ? max(0, weeklyTarget - beforeToday) / Double(remaining) : 0
    }
}

/// One finished week against the weekly total.
public struct JarvisWeekTotal: Equatable, Identifiable, Sendable {
    public let weekStart: String
    /// Monday to Sunday; nil where the day has no recording.
    public let days: [Double?]
    public let total: Double
    public let difference: Double
    public let reached: Bool
    public var id: String { weekStart }

    /// Finished weeks before the one containing `today`, newest first. A week with no recorded day is left out.
    public static func earlierWeeks(
        values: [String: Double], today: String, count: Int, weeklyTarget: Double
    ) -> [JarvisWeekTotal] {
        guard count > 0, weeklyTarget.isFinite, weeklyTarget > 0,
              let current = JarvisHealthDays.weekStart(of: today) else { return [] }
        var result: [JarvisWeekTotal] = []
        for back in 1...count {
            guard let start = JarvisHealthDays.adding(-7 * back, to: current) else { break }
            var days: [Double?] = []
            for offset in 0..<7 {
                let day = JarvisHealthDays.adding(offset, to: start) ?? ""
                days.append(values[day])
            }
            guard days.contains(where: { $0 != nil }) else { continue }
            let total = days.compactMap { $0 }.reduce(0, +)
            result.append(JarvisWeekTotal(weekStart: start, days: days, total: total,
                                          difference: total - weeklyTarget, reached: total >= weeklyTarget))
        }
        return result
    }
}

public struct JarvisTrainingEntry: Equatable, Sendable {
    public let day: String
    public let kind: JarvisHealthLogic.WorkoutKind
    public let minutes: Double

    public init(day: String, kind: JarvisHealthLogic.WorkoutKind, minutes: Double) {
        self.day = day
        self.kind = kind
        self.minutes = minutes
    }
}

public struct JarvisTrainingWeek: Equatable, Identifiable, Sendable {
    public let weekStart: String
    public let gym: Int
    public let runs: Int
    /// Recorded workout minutes (gym and run only; other activities are excluded).
    public let minutes: Double
    public let gymMinutes: Double
    public let runMinutes: Double
    public let isOnTarget: Bool
    public let isCurrent: Bool
    public var id: String { weekStart }
}

public enum JarvisTrainingWeeks {
    /// `count` weeks ending with the one containing `today`, oldest first. A week is on target when it holds at least
    /// the weekly gym sessions and runs; with no target set no week is on target.
    public static func weeks(
        entries: [JarvisTrainingEntry], today: String, count: Int, gymTarget: Double?, runTarget: Double?
    ) -> [JarvisTrainingWeek] {
        guard count > 0, let current = JarvisHealthDays.weekStart(of: today) else { return [] }
        var gym: [String: Int] = [:]
        var runs: [String: Int] = [:]
        var gymMinutes: [String: Double] = [:]
        var runMinutes: [String: Double] = [:]
        for entry in entries {
            guard let week = JarvisHealthDays.weekStart(of: entry.day) else { continue }
            let recorded = entry.minutes.isFinite && entry.minutes > 0 ? entry.minutes : 0
            switch entry.kind {
            case .gym:
                gym[week, default: 0] += 1
                gymMinutes[week, default: 0] += recorded
            case .run:
                runs[week, default: 0] += 1
                runMinutes[week, default: 0] += recorded
            case .other: break
            }
        }
        let hasTarget = (gymTarget ?? 0) > 0 || (runTarget ?? 0) > 0
        var result: [JarvisTrainingWeek] = []
        for back in stride(from: count - 1, through: 0, by: -1) {
            guard let start = JarvisHealthDays.adding(-7 * back, to: current) else { continue }
            let gymCount = gym[start] ?? 0
            let runCount = runs[start] ?? 0
            let gymMin = gymMinutes[start] ?? 0
            let runMin = runMinutes[start] ?? 0
            let onTarget = hasTarget && Double(gymCount) >= (gymTarget ?? 0) && Double(runCount) >= (runTarget ?? 0)
            result.append(JarvisTrainingWeek(weekStart: start, gym: gymCount, runs: runCount, minutes: gymMin + runMin,
                                             gymMinutes: gymMin, runMinutes: runMin,
                                             isOnTarget: onTarget, isCurrent: back == 0))
        }
        return result
    }

    /// The window's weeks of seven days, the last ending today, oldest first: the same weeks every Health tab
    /// draws. `weekStart` is each week's first day and `isCurrent` marks the one holding today.
    public static func rolling(
        entries: [JarvisTrainingEntry], window: JarvisHealthWindow, gymTarget: Double?, runTarget: Double?
    ) -> [JarvisTrainingWeek] {
        let hasTarget = (gymTarget ?? 0) > 0 || (runTarget ?? 0) > 0
        return window.buckets(.week).map { bucket in
            let inside = entries.filter { bucket.contains($0.day) }
            func minutes(_ kind: JarvisHealthLogic.WorkoutKind) -> Double {
                inside.filter { $0.kind == kind }
                    .reduce(0) { $0 + ($1.minutes.isFinite && $1.minutes > 0 ? $1.minutes : 0) }
            }
            let gym = inside.filter { $0.kind == .gym }.count
            let runs = inside.filter { $0.kind == .run }.count
            let gymMin = minutes(.gym)
            let runMin = minutes(.run)
            let onTarget = hasTarget && Double(gym) >= (gymTarget ?? 0) && Double(runs) >= (runTarget ?? 0)
            return JarvisTrainingWeek(weekStart: bucket.start, gym: gym, runs: runs, minutes: gymMin + runMin,
                                      gymMinutes: gymMin, runMinutes: runMin,
                                      isOnTarget: onTarget, isCurrent: window.isInProgress(bucket))
        }
    }

    /// Finished weeks in a row on target, counted back from the last finished week.
    public static func currentRun(in weeks: [JarvisTrainingWeek]) -> Int {
        var run = 0
        for week in weeks.reversed() where !week.isCurrent {
            if week.isOnTarget { run += 1 } else { break }
        }
        return run
    }
}

public struct JarvisLiftEntry: Equatable, Identifiable, Sendable {
    public let id: String
    public let exercise: String
    public let day: String
    /// When the lift was performed; orders lifts of the same day.
    public let performedAt: Date?
    public let weightKg: Double
    public let reps: Int
    public let sets: Int
    /// Whether the server counts this as the exercise's best lift.
    public let isBest: Bool

    public init(id: String, exercise: String, day: String, performedAt: Date? = nil, weightKg: Double, reps: Int, sets: Int, isBest: Bool = false) {
        self.id = id
        self.exercise = exercise
        self.day = day
        self.performedAt = performedAt
        self.weightKg = weightKg
        self.reps = reps
        self.sets = sets
        self.isBest = isBest
    }
}

public struct JarvisLiftRecord: Equatable, Identifiable, Sendable {
    public let entry: JarvisLiftEntry
    public let estimate: Double
    /// Over the best estimate before this entry; nil for the first entry of a lift.
    public let gain: Double?
    public let isPersonalRecord: Bool
    public var id: String { entry.id }
}

public struct JarvisLiftStrengthRow: Equatable, Identifiable, Sendable {
    public let exercise: String
    public let bestWeightKg: Double
    public let bestReps: Int
    public let estimate: Double
    /// The estimate over the body weight; nil without a body weight.
    public let multipleOfBodyWeight: Double?
    /// The estimate against the best one 90 days ago; nil when the lift had no entry by then.
    public let change90Days: Double?
    public var id: String { exercise.lowercased() }
}

public enum JarvisLiftStrength {
    /// Epley: weight × (1 + reps / 30).
    public static func estimate(weightKg: Double, reps: Int) -> Double {
        weightKg * (1 + Double(reps) / 30)
    }

    private static func key(_ exercise: String) -> String {
        exercise.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    /// Every entry with its estimate, whether it set a record for its lift and the gain over the earlier best. Newest first.
    /// Entries are given newest first; lifts of the same day order by their time, then by their position in `entries`.
    public static func records(_ entries: [JarvisLiftEntry]) -> [JarvisLiftRecord] {
        let ordered = entries.enumerated().sorted { lhs, rhs in
            if lhs.element.day != rhs.element.day { return lhs.element.day < rhs.element.day }
            let a = lhs.element.performedAt ?? .distantPast
            let b = rhs.element.performedAt ?? .distantPast
            if a != b { return a < b }
            return lhs.offset > rhs.offset
        }.map(\.element)
        var best: [String: Double] = [:]
        var result: [JarvisLiftRecord] = []
        for entry in ordered {
            let value = estimate(weightKg: entry.weightKg, reps: entry.reps)
            let previous = best[key(entry.exercise)]
            result.append(JarvisLiftRecord(entry: entry, estimate: value, gain: previous.map { value - $0 },
                                           isPersonalRecord: previous.map { value > $0 } ?? false))
            best[key(entry.exercise)] = max(previous ?? 0, value)
        }
        return result.reversed()
    }

    /// The best estimate for one lift among entries dated `before` or earlier (all entries when nil).
    public static func bestEstimate(for exercise: String, in entries: [JarvisLiftEntry], onOrBefore day: String? = nil) -> Double? {
        entries.filter { entry in key(entry.exercise) == key(exercise) && (day.map { entry.day <= $0 } ?? true) }
            .map { estimate(weightKg: $0.weightKg, reps: $0.reps) }.max()
    }

    /// One row per lift, strongest estimate first.
    public static func strength(entries: [JarvisLiftEntry], today: String, bodyWeightKg: Double?) -> [JarvisLiftStrengthRow] {
        let groups = Dictionary(grouping: entries) { key($0.exercise) }
        let cutoff = JarvisHealthDays.adding(-90, to: today)
        var rows: [JarvisLiftStrengthRow] = []
        for (_, group) in groups {
            guard let top = group.max(by: {
                estimate(weightKg: $0.weightKg, reps: $0.reps) < estimate(weightKg: $1.weightKg, reps: $1.reps)
            }) else { continue }
            let value = estimate(weightKg: top.weightKg, reps: top.reps)
            let earlier = cutoff.flatMap { bestEstimate(for: top.exercise, in: group, onOrBefore: $0) }
            let multiple = bodyWeightKg.flatMap { $0 > 0 ? value / $0 : nil }
            rows.append(JarvisLiftStrengthRow(exercise: top.exercise, bestWeightKg: top.weightKg, bestReps: top.reps,
                                              estimate: value, multipleOfBodyWeight: multiple,
                                              change90Days: earlier.map { value - $0 }))
        }
        return rows.sorted { ($0.estimate, $1.exercise) > ($1.estimate, $0.exercise) }
    }
}

/// Days with at least one logged meal over a window ending today. An unlogged day is not logged, never zero.
public struct JarvisLoggedDays: Equatable, Sendable {
    public let loggedCount: Int
    public let windowDays: Int
    public let longestStretch: Int
    /// Days in a row ending today, or yesterday while today has no meal yet.
    public let currentStretch: Int
    /// The stretch before the current one (the latest finished one when nothing is running).
    public let previousStretch: Int

    public init(logged: Set<String>, today: String, windowDays: Int) {
        var flags: [Bool] = []
        for back in stride(from: windowDays - 1, through: 0, by: -1) {
            flags.append(JarvisHealthDays.adding(-back, to: today).map { logged.contains($0) } ?? false)
        }
        var runs: [(end: Int, length: Int)] = []
        var length = 0
        for (index, isLogged) in flags.enumerated() {
            if isLogged {
                length += 1
            } else if length > 0 {
                runs.append((index - 1, length))
                length = 0
            }
        }
        if length > 0 { runs.append((flags.count - 1, length)) }
        self.windowDays = windowDays
        loggedCount = flags.filter { $0 }.count
        longestStretch = runs.map(\.length).max() ?? 0
        if let last = runs.last, last.end >= flags.count - 2 {
            currentStretch = last.length
            previousStretch = runs.count > 1 ? runs[runs.count - 2].length : 0
        } else {
            currentStretch = 0
            previousStretch = runs.last?.length ?? 0
        }
    }
}

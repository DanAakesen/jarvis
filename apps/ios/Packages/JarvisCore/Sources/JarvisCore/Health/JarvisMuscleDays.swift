import Foundation

/// Which muscles were trained on which local (Europe/Copenhagen) day. A muscle counts once per day however many logs
/// name it, and a day's muscles describe every traditional strength workout of that day. Nothing here is a workout,
/// and it is rebuilt from the current logs, so a later sync or a moved date is reflected at once.
public struct JarvisMuscleDays: Equatable, Sendable {
    private let days: [String: Set<JarvisMuscleGroup>]

    public init(_ entries: [JarvisGymLogEntry]) {
        var days: [String: Set<JarvisMuscleGroup>] = [:]
        for entry in entries where entry.isMuscleLog {
            days[Self.day(entry.performedAt), default: []].formUnion(entry.muscleGroups)
        }
        self.days = days
    }

    public static func day(_ date: Date) -> String { JarvisHealthPeriod.make(.today, now: date).startDate }

    public func groups(on day: String) -> [JarvisMuscleGroup] {
        JarvisMuscleGroup.normalized(Array(days[day] ?? []))
    }

    public func groups(on date: Date) -> [JarvisMuscleGroup] { groups(on: Self.day(date)) }

    /// The muscles a workout shows: its day's, and only for a traditional strength workout.
    public func groups(for entry: JarvisGymLogEntry) -> [JarvisMuscleGroup] {
        entry.workoutKind == .gym ? groups(on: entry.performedAt) : []
    }

    /// The number of days each muscle was trained, optionally only within `period`.
    public func dayCounts(in period: JarvisHealthPeriod? = nil) -> [JarvisMuscleGroup: Int] {
        var counts: [JarvisMuscleGroup: Int] = [:]
        for (day, groups) in days {
            if let period, day < period.startDate || day > period.endDate { continue }
            for group in groups { counts[group, default: 0] += 1 }
        }
        return counts
    }
}

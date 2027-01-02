import Foundation

/// Today's steps read from HealthKit on the Watch itself, so the complication needs neither the iPhone nor the backend.
public struct WatchStepsReading: Equatable, Sendable {
    public var measuredAt: Date
    /// Steps per hour of the day, from midnight to the hour of `measuredAt`.
    public var hourly: [Int]
    public init(measuredAt: Date, hourly: [Int]) {
        self.measuredAt = measuredAt
        self.hourly = hourly.map { max(0, $0) }
    }
    /// HealthKit returns no quantity for an hour without samples, and also when read access is denied. A day with
    /// no quantity at all is therefore unavailable, not zero steps, so no reading is made.
    public init?(measuredAt: Date, hourlySums: [Double?]) {
        guard hourlySums.contains(where: { $0 != nil }) else { return nil }
        self.init(measuredAt: measuredAt, hourly: hourlySums.map { Int(($0 ?? 0).rounded()) })
    }
    public var steps: Int { hourly.reduce(0, +) }
}

extension WatchHealthSnapshot {
    /// Steps stay visible with their own age; the rest of the snapshot keeps the age of the iPhone push.
    public static let stepsFreshness: TimeInterval = 1_200

    public var stepsAsOf: Date { stepsAt ?? generatedAt }

    public func stepsAreCurrent(at now: Date, calendar: Calendar = .current) -> Bool {
        let age = now.timeIntervalSince(stepsAsOf)
        return version == 1 && steps != nil && age >= 0 && age < Self.stepsFreshness
            && calendar.isDate(now, inSameDayAs: dayStart)
    }

    public func stepsExpireAt(calendar: Calendar = .current) -> Date {
        let ageLimit = stepsAsOf.addingTimeInterval(Self.stepsFreshness)
        let midnight = calendar.date(byAdding: .day, value: 1, to: dayStart) ?? ageLimit
        return min(ageLimit, midnight)
    }

    /// Adopts a Watch reading. Steps only grow within a day, so a lower reading never replaces a higher one
    /// (for example when the iPhone already pushed a count the Watch has not yet synced).
    public func applying(_ reading: WatchStepsReading, calendar: Calendar = .current) -> WatchHealthSnapshot {
        var base = self
        if !calendar.isDate(reading.measuredAt, inSameDayAs: dayStart) {
            guard reading.measuredAt > dayStart else { return self }
            base = rolledOver(to: reading.measuredAt, calendar: calendar)
        }
        if let current = base.steps, current > reading.steps { return base }
        base.steps = reading.steps
        base.hourlySteps = reading.hourly
        base.stepsAt = reading.measuredAt
        return base
    }

    /// Watch readings only extend a snapshot the paired iPhone has pushed. With none (never signed in, or cleared by
    /// a phone sign-out) there is nothing to extend, so a reading can never recreate signed-out data.
    public static func applying(_ reading: WatchStepsReading, to snapshot: WatchHealthSnapshot?,
                                calendar: Calendar = .current) -> WatchHealthSnapshot? {
        snapshot?.applying(reading, calendar: calendar)
    }

    /// An iPhone push must not roll the steps back to an older, lower count the Watch already has.
    public func keepingHigherSteps(from old: WatchHealthSnapshot, calendar: Calendar = .current) -> WatchHealthSnapshot {
        guard calendar.isDate(dayStart, inSameDayAs: old.dayStart), let oldSteps = old.steps,
              oldSteps > (steps ?? -1) else { return self }
        var value = self
        value.steps = oldSteps
        value.hourlySteps = old.hourlySteps
        value.stepsAt = old.stepsAsOf
        return value
    }

    /// An iPhone push that lacks a value keeps the last known one and its age. This week's numbers are never carried
    /// into another week, so after a failed read in a new week they stay unknown.
    public func retaining(_ old: WatchHealthSnapshot, calendar: Calendar = .current) -> WatchHealthSnapshot {
        // The Watch reads steps itself, so an older iPhone count must not roll them back.
        var value = keepingHigherSteps(from: old, calendar: calendar)
        var retained = false
        if value.steps == nil, let steps = old.steps {
            value.steps = steps; value.hourlySteps = old.hourlySteps; value.stepsAt = old.stepsAt; retained = true
        }
        if trainingTargetsRead != true {
            if value.stepGoal == nil, let v = old.stepGoal { value.stepGoal = v; retained = true }
            if value.gymGoal == nil, let v = old.gymGoal { value.gymGoal = v; retained = true }
            if value.runGoal == nil, let v = old.runGoal { value.runGoal = v; retained = true }
        }
        if value.dailyKcal == nil, let v = old.dailyKcal { value.dailyKcal = v; retained = true }
        if value.tasksToday == nil, let v = old.tasksToday { value.tasksToday = v; retained = true }
        // Both carry their own day, so a kept value can never be drawn as another day's.
        if value.taskSummary == nil { value.taskSummary = old.taskSummary }
        if value.weekSteps == nil { value.weekSteps = old.weekSteps }
        if weekStart == old.weekStart {
            if value.gym == nil, let v = old.gym { value.gym = v; retained = true }
            if value.runs == nil, let v = old.runs { value.runs = v; retained = true }
            if value.weeklyKcal == nil, let v = old.weeklyKcal { value.weeklyKcal = v; retained = true }
        }
        // A push without counts and without a verdict does not clear an earlier failed read.
        if gym == nil, runs == nil, trainingIncomplete == nil { value.trainingIncomplete = old.trainingIncomplete }
        if retained {
            value.generatedAt = old.generatedAt
            value.dayStart = old.dayStart
        }
        return value
    }

    /// A new day starts with no steps; goals and this week's workouts carry over, daily values do not.
    private func rolledOver(to now: Date, calendar: Calendar) -> WatchHealthSnapshot {
        var fresh = WatchHealthSnapshot(now: now, calendar: calendar)
        fresh.generatedAt = fresh.dayStart
        fresh.stepGoal = stepGoal
        fresh.gymGoal = gymGoal
        fresh.runGoal = runGoal
        fresh.trainingIncomplete = trainingIncomplete
        if fresh.weekStart == weekStart {
            fresh.gym = gym
            fresh.runs = runs
            fresh.weeklyKcal = weeklyKcal
        }
        return fresh
    }
}

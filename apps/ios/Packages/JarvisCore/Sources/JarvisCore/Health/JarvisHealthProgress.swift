import Foundation

/// The parts of `GET /health/progress` that the iPhone draws. A missing value means "no data", never zero.
public struct JarvisHealthProgress: Codable, Equatable, Sendable {
    public struct Day: Codable, Equatable, Sendable {
        public let date: String
        public let eatenKcal: Double?
        public let mealsLogged: Int
        public let budgetKcal: Double?
        public let weightKg: Double?
        public let bodyFatPercent: Double?
        public let fatMassKg: Double?
        public let leanBodyMassKg: Double?
        public let sleepHours: Double?
        /// Body figures the server rejected as another baseline; missing from an older server.
        public let excludedReadings: [String]?
    }
    public struct Stat: Codable, Equatable, Sendable {
        public let average: Double?
    }
    public struct Summary: Codable, Equatable, Sendable {
        public let current: Stat
        public let previous: Stat
        public let averageChange: Double?
    }
    public struct Protein: Codable, Equatable, Sendable {
        public let targetGrams: Double?
        public let eatenKnownGrams: Double?
        public let unknownProteinMeals: Int
    }
    public struct TodayBudget: Codable, Equatable, Sendable {
        public let protein: Protein
        /// Missing from an older server.
        public let kcal: JarvisTodayNutritionBudget.Calories?
    }
    public struct Targets: Codable, Equatable, Sendable {
        public let proteinGrams: Double?
        public let steps: Double?
        public let sleepHours: Double?
    }
    /// Energy actually burned today, from Apple Health totals; never the resting target.
    public struct TodayBurn: Codable, Equatable, Sendable {
        public let restingKcal: Double?
        public let activeKcal: Double?
        public let totalKcal: Double?
    }

    public let date: String
    public let days: [Day]
    public let previousDays: [Day]
    public let summaries: [String: Summary]
    public let todayBudget: TodayBudget
    public let targets: Targets
    /// Missing from an older server.
    public let todayBurn: TodayBurn?

    /// One night's length: the server's progress figure whenever progress covers the date (nil is not recorded),
    /// otherwise the stored sleep read's. Never the iPhone's own samples.
    public static func nightHours(on date: String, in progress: [JarvisHealthProgress?], stored: Double?) -> Double? {
        for case let value? in progress {
            if let day = value.days.first(where: { $0.date == date }) { return day.sleepHours }
        }
        return stored
    }

    /// Budget and eaten over the days in the range that have logged meals and a known budget.
    public func loggedBudget(from start: String, to end: String) -> (days: Int, budgetKcal: Double, eatenKcal: Double)? {
        let logged = days.filter { $0.date >= start && $0.date <= end && $0.mealsLogged > 0 }
            .compactMap { day -> (Double, Double)? in
                guard let budget = day.budgetKcal, let eaten = day.eatenKcal else { return nil }
                return (budget, eaten)
            }
        guard !logged.isEmpty else { return nil }
        return (logged.count, logged.reduce(0) { $0 + $1.0 }, logged.reduce(0) { $0 + $1.1 })
    }
}

/// `GET /health/progress/weekly`: the server's factual lines for the last seven completed days.
public struct JarvisHealthWeeklyAssessment: Codable, Equatable, Sendable {
    public struct Range: Codable, Equatable, Sendable {
        public let from: String
        public let to: String
    }
    public struct Fact: Codable, Equatable, Sendable {
        public let key: String
        public let text: String
    }
    public enum Group: CaseIterable, Sendable {
        case training, nutrition, body

        var keys: [String] {
            switch self {
            case .training: ["gymSessions", "runs", "strength", "activeKcal", "steps"]
            case .nutrition: ["protein"]
            case .body: ["fatMass", "leanBodyMass", "muscleMass", "weight", "sleep"]
            }
        }
    }

    public let current: Range
    public let facts: [Fact]

    /// The group's facts as one paragraph, in the server's words; nil when it has none.
    public func paragraph(_ group: Group) -> String? {
        let text = facts.filter { group.keys.contains($0.key) }.map(\.text).joined(separator: " ")
        return text.isEmpty ? nil : text
    }
}

/// Today's energy as Home and Health both show it. Burned is what Apple Health recorded. The budget is separate:
/// resting target for the full day, plus active energy so far, minus the planned deficit. Workout energy is
/// already inside active energy.
public struct JarvisDailyEnergy: Equatable, Sendable {
    public let restingBurned: Double?
    public let activeBurned: Double?
    /// Unknown unless both parts were recorded.
    public let burned: Double?
    public let restingTarget: Double?
    public let budgetActive: Double?
    public let deficit: Double?
    public let budget: Double?
    public let eaten: Double?
    public let left: Double?

    /// Today's calorie budget from progress, the same read as the burned figures. The nutrition budget read stands
    /// in when progress has none, or when only the budget read is current.
    public static func calories(
        progress: JarvisHealthProgress?, progressFailed: Bool, budget: JarvisTodayNutritionBudget?, today: String
    ) -> JarvisTodayNutritionBudget.Calories? {
        let fromProgress = progress?.date == today ? progress?.todayBudget.kcal : nil
        let fromBudget = budget?.localDate == today ? budget?.kcal : nil
        return progressFailed ? fromBudget ?? fromProgress : fromProgress ?? fromBudget
    }

    public init(calories: JarvisTodayNutritionBudget.Calories?, burn: JarvisHealthProgress.TodayBurn?) {
        restingBurned = burn?.restingKcal
        activeBurned = burn?.activeKcal
        burned = burn?.restingKcal != nil && burn?.activeKcal != nil ? burn?.totalKcal : nil
        restingTarget = calories?.restingKcal
        budgetActive = calories?.activeKcal
        deficit = calories?.deficitKcal
        budget = calories?.allowanceKcal
        eaten = calories?.eatenKcal
        left = calories?.remainingKcal ?? calories?.allowanceKcal.flatMap { allowance in
            calories?.eatenKcal.map { allowance - $0 }
        }
    }
}

public struct JarvisDailyProtein: Equatable, Sendable {
    public let target: Double?
    public let eaten: Double?
    /// Meals whose protein is unknown, so `eaten` is a lower bound.
    public let unknownMeals: Int

    /// The server's figures, or the loaded meals and target when the server does not serve progress.
    public init(progress: JarvisHealthProgress.Protein?, fallbackTarget: Double? = nil, fallbackMeals: [Double?]? = nil) {
        let known = fallbackMeals?.compactMap { $0 }
        target = (progress?.targetGrams ?? fallbackTarget).flatMap { $0 > 0 ? $0 : nil }
        eaten = progress.map(\.eatenKnownGrams) ?? known.flatMap { $0.isEmpty ? nil : $0.reduce(0, +) }
        unknownMeals = progress?.unknownProteinMeals
            ?? fallbackMeals.map { $0.count - $0.compactMap({ $0 }).count } ?? 0
    }

    public var left: Double? {
        guard let target, let eaten else { return nil }
        return max(0, target - eaten)
    }
}

/// The Health Briefing's opening lines, said only from figures that were read.
public enum JarvisHealthBriefing {
    public static func summary(
        protein: JarvisDailyProtein, energy: JarvisDailyEnergy, gymDone: Int?, gymTarget: Double?,
        trainedToday: Bool, number: (Double) -> String
    ) -> String? {
        var day: [String] = []
        if let target = protein.target, let eaten = protein.eaten {
            day.append(eaten >= target ? "\u{2019}ve hit your protein goal" : " have \(number(target - eaten)) g of protein to go")
        }
        if let left = energy.left {
            day.append(left >= 0 ? " have \(number(left)) kcal left" : " are \(number(-left)) kcal over budget")
        }
        var lines: [String] = []
        if !day.isEmpty { lines.append("You" + day.joined(separator: " and") + ".") }
        if let gymDone, let gymTarget, gymTarget > 0 {
            lines.append(trainedToday
                ? "Today\u{2019}s workout brings you to \(gymDone) of \(number(gymTarget)) gym sessions this week."
                : "\(gymDone) of \(number(gymTarget)) gym sessions done this week.")
        }
        return lines.isEmpty ? nil : lines.joined(separator: " ")
    }
}

/// The best set per exercise at the same reps in a period and in the equally long period before it.
public struct JarvisStrengthChange: Equatable, Identifiable, Sendable {
    public let exercise: String
    public let reps: Int
    public let previousKg: Double?
    public let currentKg: Double

    public var changeKg: Double? { previousKg.map { currentKg - $0 } }
    public var id: String { "\(exercise.lowercased())-\(reps)" }

    public static func progression(_ lifts: [JarvisLiftEntry], from start: String, to end: String) -> [JarvisStrengthChange] {
        guard let days = JarvisHealthDays.range(from: start, to: end)?.count,
              let previousEnd = JarvisHealthDays.adding(-1, to: start),
              let previousStart = JarvisHealthDays.adding(-days, to: start) else { return [] }
        struct Key: Hashable {
            let exercise: String
            let reps: Int
        }
        func best(_ from: String, _ to: String) -> [Key: JarvisLiftEntry] {
            var result: [Key: JarvisLiftEntry] = [:]
            for lift in lifts where lift.day >= from && lift.day <= to && lift.reps > 0 {
                let key = Key(exercise: lift.exercise.trimmingCharacters(in: .whitespaces).lowercased(), reps: lift.reps)
                if lift.weightKg >= result[key]?.weightKg ?? -.infinity { result[key] = lift }
            }
            return result
        }
        let before = best(previousStart, previousEnd)
        return best(start, end).map { key, lift in
            JarvisStrengthChange(exercise: lift.exercise, reps: key.reps, previousKg: before[key]?.weightKg,
                                 currentKg: lift.weightKg)
        }
        .sorted { ($0.exercise.lowercased(), $0.reps) < ($1.exercise.lowercased(), $1.reps) }
    }
}

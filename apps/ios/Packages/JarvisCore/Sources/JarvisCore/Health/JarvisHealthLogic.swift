import Foundation

public enum JarvisHealthPeriodPreset: String, CaseIterable, Identifiable, Sendable {
    case today
    case yesterday
    case sevenDays
    case fourteenDays
    case thirtyDays

    /// The published dashboard has exactly these four choices; yesterday remains a supported stored value.
    public static let dashboardPresets: [Self] = [.today, .sevenDays, .fourteenDays, .thirtyDays]
    public var id: String { rawValue }
    public var dayCount: Int {
        switch self {
        case .today, .yesterday: 1
        case .sevenDays: 7
        case .fourteenDays: 14
        case .thirtyDays: 30
        }
    }
}

public struct JarvisHealthPeriod: Equatable, Sendable {
    public let startDate: String
    public let endDate: String

    public init?(startDate: String, endDate: String) {
        guard Self.isDate(startDate), Self.isDate(endDate), startDate <= endDate else { return nil }
        self.startDate = startDate
        self.endDate = endDate
    }

    public var dayCount: Int {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        guard let start = Self.parseDate(startDate),
              let end = Self.parseDate(endDate),
              let days = calendar.dateComponents([.day], from: start, to: end).day else {
            return 0
        }
        return days + 1
    }

    /// Watch reads for the sessions of this period, a day wider on each side: a linked or time-matched watch workout
    /// counts on its log's day. Split so no read spans more than the query's 366 days.
    public var linkedWorkoutReads: [JarvisHealthPeriod] {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        func day(_ value: String, adding days: Int) -> String? {
            Self.parseDate(value)
                .flatMap { calendar.date(byAdding: .day, value: days, to: $0) }
                .map { Self.dateString($0, calendar: calendar) }
        }
        guard let start = day(startDate, adding: -1), let end = day(endDate, adding: 1),
              let last = day(start, adding: 366), let next = day(last, adding: 1) else { return [self] }
        let ranges = end <= last ? [(start, end)] : [(start, last), (next, end)]
        return ranges.compactMap { JarvisHealthPeriod(startDate: $0.0, endDate: $0.1) }
    }

    public static func make(
        _ preset: JarvisHealthPeriodPreset,
        now: Date = Date(),
        timeZone: TimeZone = TimeZone(identifier: "Europe/Copenhagen")!
    ) -> JarvisHealthPeriod {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        let today = calendar.startOfDay(for: now)
        let end = preset == .yesterday
            ? calendar.date(byAdding: .day, value: -1, to: today)!
            : today
        let start = calendar.date(byAdding: .day, value: -(preset.dayCount - 1), to: end)!
        return JarvisHealthPeriod(
            startDate: dateString(start, calendar: calendar),
            endDate: dateString(end, calendar: calendar)
        )!
    }

    private static func isDate(_ value: String) -> Bool {
        parseDate(value) != nil
    }

    private static func parseDate(_ value: String) -> Date? {
        guard value.range(of: #"^\d{4}-\d{2}-\d{2}$"#, options: .regularExpression) != nil else { return nil }
        let parts = value.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return nil }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        var components = DateComponents()
        components.calendar = calendar
        components.timeZone = calendar.timeZone
        components.year = parts[0]
        components.month = parts[1]
        components.day = parts[2]
        guard let date = calendar.date(from: components) else { return nil }
        let roundTrip = calendar.dateComponents([.year, .month, .day], from: date)
        guard roundTrip.year == parts[0], roundTrip.month == parts[1], roundTrip.day == parts[2] else {
            return nil
        }
        return date
    }

    private static func dateString(_ date: Date, calendar: Calendar) -> String {
        let components = calendar.dateComponents([.year, .month, .day], from: date)
        return String(
            format: "%04d-%02d-%02d",
            components.year ?? 0,
            components.month ?? 0,
            components.day ?? 0
        )
    }
}

public enum JarvisHealthLogic {
    public static func ringProgress(value: Double?, target: Double?) -> Double? {
        guard let value, let target, value.isFinite, target.isFinite, value >= 0, target >= 0 else {
            return nil
        }
        guard target > 0 else { return value > 0 ? 1 : 0 }
        return min(max(value / target, 0), 1)
    }

    public static func scaledWeeklyTarget(_ target: Double?, days: Int) -> Double? {
        guard let target, target.isFinite, target >= 0, days > 0 else { return nil }
        return target * Double(days) / 7
    }

    public static func sessionTarget(_ weekly: Double?, days: Int) -> Double? {
        scaledWeeklyTarget(weekly, days: days)?.rounded(.up)
    }

    public static func calorieBalance(eaten: Double?, restingKcal: Double?, deficitKcal: Double?) -> (amount: Double, isOver: Bool)? {
        guard let eaten, let restingKcal, let deficitKcal,
              eaten.isFinite, restingKcal.isFinite, deficitKcal.isFinite,
              eaten >= 0, restingKcal >= 0, deficitKcal >= 0 else {
            return nil
        }
        let difference = restingKcal - deficitKcal - eaten
        return (abs(difference), difference < 0)
    }

    /// Apple Health types that are too generic/ambiguous to decide by themselves and may fall back to `activity_identifier`.
    private static let fallbackAppleWorkoutTypes: Set<String> = [
        "", "other", "3000", "unknown", "treadmill"
    ]

    private static let nonCountedActivityPattern =
        #"(?:^|[^\p{L}\p{N}])(?:walk|walking|walks|gå|gåtur|hike|hiking|cycle|cycling|bike|biking|swim|swimming|hiit|cross\s*training|core\s*training|yoga|pilates|rowing|elliptical|stair\s*climbing|stairmaster|mobility|stretch|stretching|sauna)(?:$|[^\p{L}\p{N}])"#
    private static let manualRunTitlePattern =
        #"(?:^|[^\p{L}\p{N}])(?:running|run|løb|løbetur)(?:$|[^\p{L}\p{N}])"#
    private static let manualStrengthTitlePattern =
        #"(?:^|[^\p{L}\p{N}])(?:strength|weight\s*training|weightlifting|styrke|styrketræning)(?:$|[^\p{L}\p{N}])"#
    private static let manualGymWordPattern =
        #"(?:^|[^\p{L}\p{N}])gym(?:$|[^\p{L}\p{N}])"#
    private static let manualGymDestinationPattern =
        #"(?:^|[^\p{L}\p{N}])(?:to|from|til|fra)\s+(?:the\s+)?gym(?:$|[^\p{L}\p{N}])"#

    public static func workoutKind(_ value: String?, activityIdentifier: String? = nil) -> WorkoutKind {
        let normalized = normalizedWorkoutType(value)
        let direct = directWorkoutKind(normalized)
        if direct.isCountedWorkout { return direct }
        if fallbackAppleWorkoutTypes.contains(normalized), let activityIdentifier {
            return directWorkoutKind(normalizedWorkoutType(activityIdentifier))
        }
        return .other
    }

    private static func directWorkoutKind(_ normalized: String) -> WorkoutKind {
        if let code = UInt(normalized) {
            if code == 20 || code == 50 { return .gym }
            if code == 37 { return .run }
            return .other
        }
        if [
            "gym", "gymworkout", "gymsession", "strength", "strengthtraining",
            "traditionalstrengthtraining", "functionalstrengthtraining", "weighttraining", "weightlifting",
            "chest", "back", "arms", "legs",
            "chesttricepscore", "backbicepscore", "armsshoulders", "legscore"
        ].contains(normalized) {
            return .gym
        }
        if [
            "run", "runs", "running",
            "outdoorrun", "outdoorrunning", "indoorrun", "indoorrunning",
            "trailrun", "trailrunning", "trackrun", "trackrunning",
            "treadmillrun", "treadmillrunning"
        ].contains(normalized) {
            return .run
        }
        return .other
    }

    public static func isCountedWorkout(_ value: String?, activityIdentifier: String? = nil) -> Bool {
        workoutKind(value, activityIdentifier: activityIdentifier).isCountedWorkout
    }

    /// Classifies a free-text manual workout title. Known non-counted activities (walks, cycling, HIIT, ...) win over
    /// conflicting words such as "Treadmill walk" or "Walking to the gym".
    public static func classifyManualTitle(_ title: String?) -> WorkoutKind {
        let raw = (title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty else { return .other }
        let normalized = raw
            .replacingOccurrences(of: #"([a-z0-9])([A-Z])"#, with: "$1 $2", options: .regularExpression)
            .lowercased()
            .replacingOccurrences(of: "strenght", with: "strength")
        if normalized.range(of: nonCountedActivityPattern, options: .regularExpression) != nil {
            return .other
        }
        if normalized.range(of: manualRunTitlePattern, options: .regularExpression) != nil {
            return .run
        }
        if normalized.range(of: manualStrengthTitlePattern, options: .regularExpression) != nil {
            return .gym
        }
        if normalized.range(of: manualGymWordPattern, options: .regularExpression) != nil,
           normalized.range(of: manualGymDestinationPattern, options: .regularExpression) == nil {
            return .gym
        }
        return .other
    }

    /// Classifies a workout using its activity type, optional `activity_identifier` fallback, and explicit manual
    /// metadata (muscle groups, session type, title). Mirrors backend `workout-type.ts`:
    /// - bare equipment like "treadmill" is ambiguous unless backed by a running identifier
    /// - a known non-counted Apple Health type (e.g. walking) wins over a conflicting identifier
    /// - manual cardio counts as a run only when its title names an explicit run ("Morning run", "Løbetur")
    public static func workoutKind(
        type: String?,
        activityIdentifier: String? = nil,
        session: String? = nil,
        muscleGroups: [JarvisMuscleGroup] = [],
        title: String? = nil,
        isManual: Bool = false
    ) -> WorkoutKind {
        let synced = workoutKind(type, activityIdentifier: activityIdentifier)
        if synced.isCountedWorkout { return synced }

        let normalizedType = normalizedWorkoutType(type)
        if !isManual && !fallbackAppleWorkoutTypes.contains(normalizedType) {
            return .other
        }

        if !muscleGroups.isEmpty {
            if muscleGroups.contains(where: { $0 != .cardio }) { return .gym }
            return classifyManualTitle(title) == .run ? .run : .other
        }

        let normalizedSession = (session ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if [
            "strength", "gym",
            "chest", "back", "arms", "legs",
            "chest_triceps_core", "back_biceps_core", "arms_shoulders", "legs_core"
        ].contains(normalizedSession) {
            return .gym
        }
        if normalizedSession == "cardio" {
            return classifyManualTitle(title) == .run ? .run : .other
        }
        if !normalizedSession.isEmpty && normalizedSession != "other" {
            let fromSession = workoutKind(normalizedSession)
            if fromSession.isCountedWorkout { return fromSession }
        }
        return isManual ? classifyManualTitle(title) : .other
    }

    /// Classifies a query or merged workout row dictionary without requiring target-local `JSONValue` extensions.
    public static func workoutKind(row: [String: JSONValue]) -> WorkoutKind {
        func text(_ value: JSONValue?) -> String? {
            guard case .string(let string) = value else { return nil }
            return string
        }
        let muscleGroups: [JarvisMuscleGroup]
        if case .array(let items)? = row["muscle_groups"] {
            muscleGroups = items.compactMap { item -> JarvisMuscleGroup? in
                guard case .string(let raw) = item else { return nil }
                return JarvisMuscleGroup(rawValue: raw)
            }
        } else {
            muscleGroups = []
        }
        // A linked log's own category wins; the Watch decides only when the log names none.
        if text(row["manual_workout_id"]) != nil, text(row["apple_workout_id"]) != nil {
            let logged = workoutKind(
                type: nil, session: text(row["session"]), muscleGroups: muscleGroups,
                title: text(row["title"]), isManual: true
            )
            if logged.isCountedWorkout { return logged }
        }
        return workoutKind(
            type: text(row["workout_type"]),
            activityIdentifier: text(row["activity_identifier"]),
            session: text(row["session"]),
            muscleGroups: muscleGroups,
            title: text(row["title"]),
            isManual: text(row["manual_workout_id"]) != nil
        )
    }

    public static func normalizedWorkoutType(_ value: String?) -> String {
        let raw = (value ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        // Older sync versions encoded the Objective-C enum's debug description instead of its activity name.
        let stripped = raw
            .replacingOccurrences(of: #"^HKWorkoutActivityType[._ -]*"#, with: "", options: [.regularExpression, .caseInsensitive])
            .filter { $0.isLetter || $0.isNumber }
            .lowercased()
            .replacingOccurrences(of: #"^(?:init)?(?:rawvalue|healthkit)([0-9]+)$"#, with: "$1", options: .regularExpression)
        return stripped.replacingOccurrences(of: "strenght", with: "strength")
    }

    /// Metric history can arrive in separate pages and under multiple source names.
    public static func measurementsNewestFirst(_ rows: [[String: JSONValue]]) -> [[String: JSONValue]] {
        rows.map { row in
            let key: String
            if case .string(let raw) = row["metric_date"] {
                key = day(raw) ?? ""
            } else {
                key = ""
            }
            return (day: key, row: row)
        }
        .sorted { $0.day > $1.day }
        .map(\.row)
    }

    /// Date-only API fields are already local days. Timestamp fallbacks use the backend's Copenhagen day.
    public static func day(_ value: String?) -> String? {
        guard let value else { return nil }
        if value.count == 10, JarvisHealthPeriod(startDate: value, endDate: value) != nil { return value }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        var instant = formatter.date(from: value)
        if instant == nil {
            formatter.formatOptions = [.withInternetDateTime]
            instant = formatter.date(from: value)
        }
        guard let instant else { return nil }
        return JarvisHealthPeriod.make(.today, now: instant).startDate
    }

    public static func bodyMetricName(_ value: String?, matching key: BodyMetric) -> Bool {
        guard let value else { return false }
        switch key {
        case .weight:
            return ["weight_body_mass", "body_mass", "body_weight", "weight"].contains(value.lowercased())
        case .fatPercent:
            return value.lowercased() == "body_fat_percentage"
        case .leanMass:
            return value.lowercased() == "lean_body_mass"
        }
    }

    /// Native HealthKit and imported scales can publish weight under different names.
    public static func latestBodyMetric(in catalog: [[String: JSONValue]], matching kind: BodyMetric) -> String? {
        func text(_ field: JSONValue?) -> String {
            if case .string(let value) = field { return value }
            return ""
        }
        let matches = catalog.filter { bodyMetricName(text($0["metric_name"]), matching: kind) }
        let newest = matches.max { lhs, rhs in
            (text(lhs["last_date"]), text(lhs["latest_updated_at"])) <
                (text(rhs["last_date"]), text(rhs["latest_updated_at"]))
        }
        return newest.map { text($0["metric_name"]) }
    }

    public enum WorkoutKind: Equatable, Sendable {
        case gym
        case run
        case other

        /// Only gym (strength) and running sessions count as workouts.
        public var isCountedWorkout: Bool { self != .other }
    }

    public enum BodyMetric: Sendable {
        case weight
        case fatPercent
        case leanMass
    }
}

/// Identifies the same HealthKit workout on the phone and in retained sync data.
/// The owner's link comes first; a manual gym log without one follows Home's two-hour gym-session match.
public struct JarvisHealthWorkoutIdentity: Sendable {
    public enum Source: Sendable { case healthKit, manual }
    public let source: Source
    public let id: String?
    public let healthKitID: String?
    public let start: Date
    public let kind: JarvisHealthLogic.WorkoutKind
    /// One side of the owner's link, which matches by HealthKit id only.
    public let isLinked: Bool

    public init(
        id: String?,
        start: Date,
        kind: JarvisHealthLogic.WorkoutKind,
        source: Source = .healthKit,
        healthKitID: String? = nil,
        isLinked: Bool = false
    ) {
        self.isLinked = isLinked
        self.source = source
        self.id = id
        self.healthKitID = healthKitID ?? (source == .healthKit ? id : nil)
        self.start = start
        self.kind = kind
    }

    public func matches(_ other: Self) -> Bool {
        if let healthKitID, let otherHealthKitID = other.healthKitID {
            return healthKitID.lowercased() == otherHealthKitID.lowercased()
        }
        if isLinked || other.isLinked { return false }
        if source == other.source, let id, let otherID = other.id { return id.lowercased() == otherID.lowercased() }
        // Non-workout activities (walks, generic cardio, ...) never merge across manual and HealthKit by time.
        if source != other.source, !kind.isCountedWorkout { return false }
        guard kind == other.kind else { return false }
        let window: TimeInterval = (source != other.source && kind.isCountedWorkout) || kind == .gym ? 7200 : 90
        return abs(start.timeIntervalSince(other.start)) < window
    }
}

import Foundation

/// The twelve fixed muscle groups of a workout. The raw value is what the training routes send and return.
public enum JarvisMuscleGroup: String, CaseIterable, Codable, Identifiable, Sendable {
    case chest = "Chest"
    case back = "Back"
    case shoulders = "Shoulders"
    case biceps = "Biceps"
    case triceps = "Triceps"
    case forearms = "Forearms"
    case core = "Core"
    case glutes = "Glutes"
    case quads = "Quads"
    case hamstrings = "Hamstrings"
    case calves = "Calves"
    case cardio = "Cardio"

    public var id: String { rawValue }
    public var title: String { rawValue }

    /// The groups without duplicates, in the fixed order.
    public static func normalized(_ groups: [JarvisMuscleGroup]) -> [JarvisMuscleGroup] {
        allCases.filter(groups.contains)
    }
}

/// What the phone accepts in the log forms. They are tighter than the server's own limits (weight 0 to 1000 kg,
/// 1 to 1000 reps, 1 to 100 sets) so a slip such as an extra zero is caught before it is saved.
public enum JarvisTrainingLimits {
    public static let weightKg: ClosedRange<Double> = 0...1000
    public static let reps: ClosedRange<Int> = 1...100
    public static let sets: ClosedRange<Int> = 1...20
    public static let minutes: ClosedRange<Int> = 1...1440
    public static let weightDecimals = 2
}

/// Why a typed number was refused.
public enum JarvisNumberProblem: Error, Equatable, Sendable {
    case empty
    case notANumber
    /// More decimals than allowed. "1,000" and "1.000" land here: they are never read as a thousand or as one.
    case tooManyDecimals
    case outOfRange
}

/// Reads the numbers typed into the log forms. A comma and a dot both work as the decimal mark; anything else is
/// refused instead of guessed.
public enum JarvisNumberInput {
    public static func decimal(_ text: String, in range: ClosedRange<Double> = 0...1_000_000_000,
                               maxDecimals: Int = JarvisTrainingLimits.weightDecimals) -> Result<Double, JarvisNumberProblem> {
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { return .failure(.empty) }
        guard value.range(of: #"^(?:[0-9]+(?:[.,][0-9]*)?|[.,][0-9]+)$"#, options: .regularExpression) != nil else {
            return .failure(.notANumber)
        }
        let parts = value.split(omittingEmptySubsequences: false, whereSeparator: { $0 == "." || $0 == "," })
        guard (parts.count > 1 ? parts[1].count : 0) <= maxDecimals else { return .failure(.tooManyDecimals) }
        guard let number = Double(value.replacingOccurrences(of: ",", with: ".")), number.isFinite else {
            return .failure(.notANumber)
        }
        return range.contains(number) ? .success(number) : .failure(.outOfRange)
    }

    public static func integer(_ text: String, in range: ClosedRange<Int> = 0...Int.max) -> Result<Int, JarvisNumberProblem> {
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { return .failure(.empty) }
        guard value.range(of: #"^[0-9]{1,9}$"#, options: .regularExpression) != nil, let number = Int(value) else {
            return .failure(.notANumber)
        }
        return range.contains(number) ? .success(number) : .failure(.outOfRange)
    }
}

/// The kg, reps and sets of a max lift as typed. The first field with a problem is reported.
public struct JarvisLiftNumbers: Equatable, Sendable {
    public enum Field: Equatable, Sendable { case weight, reps, sets }

    public struct Problem: Error, Equatable, Sendable {
        public let field: Field
        public let reason: JarvisNumberProblem

        /// What to tell the person, naming the field and the limit.
        public var message: String {
            let name: String
            let limit: String
            switch field {
            case .weight:
                name = "Weight"
                limit = "a number from 0 to \(Int(JarvisTrainingLimits.weightKg.upperBound)) kg with at most \(JarvisTrainingLimits.weightDecimals) decimals"
            case .reps:
                name = "Reps"
                limit = "a whole number from \(JarvisTrainingLimits.reps.lowerBound) to \(JarvisTrainingLimits.reps.upperBound)"
            case .sets:
                name = "Sets"
                limit = "a whole number from \(JarvisTrainingLimits.sets.lowerBound) to \(JarvisTrainingLimits.sets.upperBound)"
            }
            switch reason {
            case .empty: return "\(name) is required."
            case .tooManyDecimals: return "\(name) takes at most \(JarvisTrainingLimits.weightDecimals) decimals, so 1.000 is not read as 1 or as 1000."
            case .notANumber, .outOfRange: return "\(name) must be \(limit)."
            }
        }
    }

    public let weightKg: Double
    public let reps: Int
    public let sets: Int

    /// The first field that has text and cannot be used, so a form can explain a typo without complaining about
    /// fields that are still empty.
    public static func typedProblem(weight: String, reps: String, sets: String) -> Problem? {
        func blank(_ text: String) -> Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        if !blank(weight), case .failure(let reason) = JarvisNumberInput.decimal(weight, in: JarvisTrainingLimits.weightKg) {
            return Problem(field: .weight, reason: reason)
        }
        if !blank(reps), case .failure(let reason) = JarvisNumberInput.integer(reps, in: JarvisTrainingLimits.reps) {
            return Problem(field: .reps, reason: reason)
        }
        if !blank(sets), case .failure(let reason) = JarvisNumberInput.integer(sets, in: JarvisTrainingLimits.sets) {
            return Problem(field: .sets, reason: reason)
        }
        return nil
    }

    public static func parse(weight: String, reps: String, sets: String) -> Result<JarvisLiftNumbers, Problem> {
        JarvisNumberInput.decimal(weight, in: JarvisTrainingLimits.weightKg)
            .mapError { Problem(field: .weight, reason: $0) }
            .flatMap { kg in
                JarvisNumberInput.integer(reps, in: JarvisTrainingLimits.reps)
                    .mapError { Problem(field: .reps, reason: $0) }
                    .flatMap { repCount in
                        JarvisNumberInput.integer(sets, in: JarvisTrainingLimits.sets)
                            .mapError { Problem(field: .sets, reason: $0) }
                            .map { JarvisLiftNumbers(weightKg: kg, reps: repCount, sets: $0) }
                    }
            }
    }
}

/// An exercise logged before, with the values of its latest max lift.
public struct JarvisExerciseSuggestion: Codable, Equatable, Identifiable, Sendable {
    public let exerciseName: String
    public let exerciseKey: String
    public let weightKg: Double
    public let reps: Int
    public let sets: Int
    public let performedAt: String
    public var id: String { exerciseKey }

    public init(exerciseName: String, exerciseKey: String, weightKg: Double, reps: Int, sets: Int, performedAt: String) {
        self.exerciseName = exerciseName
        self.exerciseKey = exerciseKey
        self.weightKg = weightKg
        self.reps = reps
        self.sets = sets
        self.performedAt = performedAt
    }

    var performedDate: Date? {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = formatter.date(from: performedAt) { return date }
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.date(from: performedAt)
    }
}

/// The last exercise list the server returned, kept so the write-in list still works without a connection.
public struct JarvisExerciseCache: @unchecked Sendable {
    private let defaults: UserDefaults
    private let key: String

    public init(defaults: UserDefaults = .standard, key: String = JarvisTrainingLocalData.exercisesKey) {
        self.defaults = defaults
        self.key = key
    }

    public func load() -> [JarvisExerciseSuggestion] {
        guard let data = defaults.data(forKey: key) else { return [] }
        return (try? JSONDecoder().decode([JarvisExerciseSuggestion].self, from: data)) ?? []
    }

    public func save(_ items: [JarvisExerciseSuggestion]) {
        guard let data = try? JSONEncoder().encode(items) else { return }
        defaults.set(data, forKey: key)
    }
}

/// The exercise write-in list: earlier exercises, most recently used first.
public enum JarvisExerciseList {
    /// Matches the server's own key (trimmed and lower-cased) so two spellings it keeps apart stay apart here too.
    static func key(_ name: String) -> String {
        name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    /// One row per exercise (the most recent use), newest first. Rows with the same time keep the server's order.
    public static func ordered(_ items: [JarvisExerciseSuggestion]) -> [JarvisExerciseSuggestion] {
        let dated = items.enumerated().map { (index: $0.offset, item: $0.element, date: $0.element.performedDate ?? .distantPast) }
        let sorted = dated.sorted { $0.date != $1.date ? $0.date > $1.date : $0.index < $1.index }
        var seen: Set<String> = []
        return sorted.compactMap { seen.insert(key($0.item.exerciseName)).inserted ? $0.item : nil }
    }

    /// The suggestions for what is typed so far: names that start with it first, then names that contain it. An empty
    /// field offers the list as it is. The order of `items` is kept inside each group.
    public static func matching(_ text: String, in items: [JarvisExerciseSuggestion], limit: Int = 8) -> [JarvisExerciseSuggestion] {
        let query = key(text)
        guard !query.isEmpty else { return Array(items.prefix(limit)) }
        let names = items.map { (item: $0, name: key($0.exerciseName)) }
        let prefix = names.filter { $0.name.hasPrefix(query) }
        let contains = names.filter { !$0.name.hasPrefix(query) && $0.name.contains(query) }
        return Array((prefix + contains).map(\.item).filter { key($0.exerciseName) != query }.prefix(limit))
    }

    /// The earlier exercise with exactly this name, for pre-filling kg, reps and sets.
    public static func prefill(for text: String, in items: [JarvisExerciseSuggestion]) -> JarvisExerciseSuggestion? {
        let query = key(text)
        guard !query.isEmpty else { return nil }
        return items.first { key($0.exerciseName) == query }
    }
}

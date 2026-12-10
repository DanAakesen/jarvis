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

/// Reads the numbers typed into the log forms. A comma and a dot both work as the decimal mark; anything else is
/// refused instead of guessed.
public enum JarvisNumberInput {
    public static func decimal(_ text: String) -> Double? {
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard value.range(of: #"^(?:[0-9]+(?:[.,][0-9]*)?|[.,][0-9]+)$"#, options: .regularExpression) != nil else {
            return nil
        }
        let number = Double(value.replacingOccurrences(of: ",", with: "."))
        return number.flatMap { $0.isFinite ? $0 : nil }
    }

    public static func integer(_ text: String) -> Int? {
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard value.range(of: #"^[0-9]{1,9}$"#, options: .regularExpression) != nil else { return nil }
        return Int(value)
    }
}

/// An exercise logged before, with the values of its latest max lift.
public struct JarvisExerciseSuggestion: Decodable, Equatable, Identifiable, Sendable {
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

/// The exercise write-in list: earlier exercises, most recently used first.
public enum JarvisExerciseList {
    static func key(_ name: String) -> String {
        name.trimmingCharacters(in: .whitespacesAndNewlines).folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil)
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

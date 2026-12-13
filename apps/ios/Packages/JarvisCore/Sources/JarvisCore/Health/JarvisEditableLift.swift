import Foundation

public struct JarvisLiftEdit: Encodable, Equatable, Sendable {
    public let exerciseName: String
    public let weightKg: Double
    public let reps: Int
    public let sets: Int

    public init(exerciseName: String, weightKg: Double, reps: Int, sets: Int) {
        self.exerciseName = exerciseName.trimmingCharacters(in: .whitespacesAndNewlines)
        self.weightKg = weightKg
        self.reps = reps
        self.sets = sets
    }

    public var isValid: Bool {
        JarvisLiftDraft(idempotencyKey: UUID(), exerciseName: exerciseName, weightKg: weightKg, reps: reps, sets: sets).isValid
    }
}

/// Retains the actual write identity; display values must never be used to locate a lift.
public struct JarvisEditableLift: Identifiable, Equatable, Sendable {
    public let id: String
    public let value: JarvisLiftEdit
    public let performedAt: String

    public init?(row: [String: JSONValue]) {
        guard case let .string(name)? = row["exerciseName"],
              case let .number(weight)? = row["weightKg"],
              case let .number(reps)? = row["reps"], case let .number(sets)? = row["sets"],
              reps.isFinite, sets.isFinite, (1...1000).contains(reps), (1...100).contains(sets),
              reps.rounded() == reps, sets.rounded() == sets,
              case let .string(date)? = row["performedAt"],
              case let .string(id)? = row["id"], UUID(uuidString: id) != nil else { return nil }
        value = JarvisLiftEdit(exerciseName: name, weightKg: weight, reps: Int(reps), sets: Int(sets))
        guard value.isValid else { return nil }
        performedAt = date
        self.id = id
    }
}

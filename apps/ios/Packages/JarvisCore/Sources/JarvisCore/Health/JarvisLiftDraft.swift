import Foundation

public struct JarvisLiftDraft: Encodable, Equatable, Sendable {
    public let idempotencyKey: UUID
    public let exerciseName: String
    public let weightKg: Double
    public let reps: Int
    public let sets: Int
    /// When the lift was done; the server uses its own clock when this is nil.
    public let performedAt: Date?

    public init(
        idempotencyKey: UUID,
        exerciseName: String,
        weightKg: Double,
        reps: Int,
        sets: Int,
        performedAt: Date? = nil
    ) {
        self.idempotencyKey = idempotencyKey
        self.exerciseName = exerciseName.trimmingCharacters(in: .whitespacesAndNewlines)
        self.weightKg = weightKg
        self.reps = reps
        self.sets = sets
        self.performedAt = performedAt
    }

    private enum CodingKeys: String, CodingKey {
        case idempotencyKey, exerciseName, weightKg, reps, sets, performedAt
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(idempotencyKey, forKey: .idempotencyKey)
        try container.encode(exerciseName, forKey: .exerciseName)
        try container.encode(weightKg, forKey: .weightKg)
        try container.encode(reps, forKey: .reps)
        try container.encode(sets, forKey: .sets)
        try container.encodeIfPresent(performedAt.map(JarvisWorkoutDraft.timestamp), forKey: .performedAt)
    }

    public var isValid: Bool {
        !exerciseName.isEmpty && exerciseName.utf16.count <= 80 &&
            !exerciseName.unicodeScalars.contains { $0.value <= 0x1f || $0.value == 0x7f } &&
            weightKg.isFinite && (0...1000).contains(weightKg) &&
            abs(weightKg * 100 - (weightKg * 100).rounded()) < 1e-7 &&
            (1...1000).contains(reps) && (1...100).contains(sets)
    }
}

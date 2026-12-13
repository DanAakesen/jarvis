import Foundation

/// What Scan meal gets back for one photo (`POST /health/meals/estimate`). Nothing of it is saved until the owner
/// confirms; the values are the model's estimate for the whole visible portion.
public struct JarvisMealPhotoEstimate: Decodable, Equatable, Sendable {
    public let name: String
    public let mealType: String?
    public let energyKcal: Double
    public let proteinGrams: Double
    public let carbsGrams: Double
    public let fatGrams: Double
    public let fiberGrams: Double

    public init(name: String, mealType: String?, energyKcal: Double, proteinGrams: Double, carbsGrams: Double,
                fatGrams: Double, fiberGrams: Double) {
        self.name = name
        self.mealType = mealType
        self.energyKcal = energyKcal
        self.proteinGrams = proteinGrams
        self.carbsGrams = carbsGrams
        self.fatGrams = fatGrams
        self.fiberGrams = fiberGrams
    }
}

/// The server's answer to one photo: an estimate, or an honest "no estimate is possible".
public enum JarvisMealEstimateOutcome: Equatable, Sendable {
    case estimated(JarvisMealPhotoEstimate)
    case couldNotEstimate

    /// Reads a 200 body. Anything that is not one of the two documented shapes is an invalid response, never a
    /// guessed estimate.
    public static func parse(_ body: Data) throws -> Self {
        struct Envelope: Decodable {
            let status: String
            let estimate: JarvisMealPhotoEstimate?
        }
        guard body.count <= 16_384, let envelope = try? JSONDecoder().decode(Envelope.self, from: body) else {
            throw JarvisHealthClientError.invalidResponse
        }
        switch envelope.status {
        case "could_not_estimate":
            return .couldNotEstimate
        case "estimated":
            guard let estimate = envelope.estimate,
                  !estimate.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  estimate.mealType.map(JarvisMealEstimateDraft.mealTypes.contains) ?? true,
                  [estimate.energyKcal, estimate.proteinGrams, estimate.carbsGrams, estimate.fatGrams, estimate.fiberGrams]
                    .allSatisfy({ $0.isFinite && $0 >= 0 }), estimate.energyKcal > 0 else {
                throw JarvisHealthClientError.invalidResponse
            }
            return .estimated(estimate)
        default:
            throw JarvisHealthClientError.invalidResponse
        }
    }
}

/// Why no estimate came back. Each case has its own honest line on screen.
public enum JarvisMealEstimateFailure: Error, Equatable, Sendable {
    /// Another estimate is still running on the server (429 `estimate_in_progress`).
    case busy
    /// The server could not get an estimate (503).
    case unavailable
    /// No answer in time.
    case timedOut
    /// The request did not reach the server.
    case offline
    /// The server refused the photo (not a JPEG, or too large).
    case photoRejected
    /// Signed out or not the owner.
    case signIn
    case invalidResponse

    public init(_ error: Error) {
        if let failure = error as? JarvisMealEstimateFailure {
            self = failure
            return
        }
        guard let client = error as? JarvisClientError else {
            self = .invalidResponse
            return
        }
        switch client {
        case .rateLimited: self = .busy
        case .serviceUnavailable: self = .unavailable
        case .timedOut: self = .timedOut
        case .networkFailure: self = .offline
        case .httpStatus(400), .httpStatus(413), .invalidRequest: self = .photoRejected
        case .signInRequired, .notOwner: self = .signIn
        case .httpStatus: self = .unavailable
        default: self = .invalidResponse
        }
    }

    public var message: String {
        switch self {
        case .busy: "Another estimate is still running. Try again in a moment."
        case .unavailable: "Jarvis could not estimate this meal right now. Try again, or log it by hand."
        case .timedOut: "The estimate took too long. Try again, or log it by hand."
        case .offline: "No connection. Try again when you are online."
        case .photoRejected: "This photo could not be used. Take another one."
        case .signIn: "Sign in again to scan a meal."
        case .invalidResponse: "The estimate could not be read. Try again, or log it by hand."
        }
    }
}

/// The estimate as the owner corrects it before saving. The save key and the meal time are fixed when the
/// estimate arrives, so a retry of the same save can never log the meal twice.
public struct JarvisMealEstimateDraft: Equatable, Sendable {
    public static let mealTypes = ["breakfast", "lunch", "dinner", "snack", "other"]
    public static let energyRange: ClosedRange<Double> = 0...10_000
    public static let gramsRange: ClosedRange<Double> = 0...1_000
    public static let maximumNameLength = 200

    public enum Field: String, CaseIterable, Sendable {
        case name, energy, protein, carbs, fat, fiber

        public var title: String {
            switch self {
            case .name: "Name"
            case .energy: "Energy"
            case .protein: "Protein"
            case .carbs: "Carbs"
            case .fat: "Fat"
            case .fiber: "Fibre"
            }
        }

        /// What a valid value is, for the line under the fields.
        public var rule: String {
            switch self {
            case .name: "a name of at most 200 characters"
            case .energy: "more than 0 and at most 10,000 kcal"
            default: "0 to 1,000 g, or leave it blank"
            }
        }
    }

    public let idempotencyKey: UUID
    public let occurredAt: Date
    public var name: String
    public var mealType: String?
    public var energy: String
    public var protein: String
    public var carbs: String
    public var fat: String
    public var fiber: String

    public init(estimate: JarvisMealPhotoEstimate, takenAt: Date, idempotencyKey: UUID = UUID()) {
        self.idempotencyKey = idempotencyKey
        self.occurredAt = takenAt
        name = estimate.name.trimmingCharacters(in: .whitespacesAndNewlines)
        mealType = estimate.mealType.flatMap { Self.mealTypes.contains($0) ? $0 : nil }
        energy = Self.text(estimate.energyKcal)
        protein = Self.text(estimate.proteinGrams)
        carbs = Self.text(estimate.carbsGrams)
        fat = Self.text(estimate.fatGrams)
        fiber = Self.text(estimate.fiberGrams)
    }

    /// A number as it is put in a field: no grouping, at most one decimal, a dot as the decimal mark.
    public static func text(_ value: Double) -> String {
        let rounded = (value * 10).rounded() / 10
        return rounded == rounded.rounded() ? String(Int(rounded)) : String(format: "%.1f", rounded)
    }

    public func text(_ field: Field) -> String {
        switch field {
        case .name: name
        case .energy: energy
        case .protein: protein
        case .carbs: carbs
        case .fat: fat
        case .fiber: fiber
        }
    }

    public mutating func set(_ field: Field, _ value: String) {
        switch field {
        case .name: name = value
        case .energy: energy = value
        case .protein: protein = value
        case .carbs: carbs = value
        case .fat: fat = value
        case .fiber: fiber = value
        }
    }

    private var trimmedName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }

    private func grams(_ text: String) -> Result<Double?, JarvisNumberProblem> {
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return .success(nil) }
        return JarvisNumberInput.decimal(text, in: Self.gramsRange, maxDecimals: 1).map { Optional($0) }
    }

    /// The fields that cannot be saved as typed, in screen order.
    public var invalidFields: [Field] {
        Field.allCases.filter { field in
            switch field {
            case .name:
                let name = trimmedName
                return name.isEmpty || name.count > Self.maximumNameLength
                    || name.unicodeScalars.contains { $0.properties.generalCategory == .control || $0.properties.generalCategory == .format }
            case .energy:
                guard case .success(let kcal) = JarvisNumberInput.decimal(energy, in: Self.energyRange, maxDecimals: 1) else { return true }
                return kcal <= 0
            default:
                if case .failure = grams(text(field)) { return true }
                return false
            }
        }
    }

    /// The save request (`POST /health/meals`): the corrected values, marked as a confirmed photo estimate. Nil while
    /// a field is invalid. A blank macro is sent as unknown, never as zero.
    public func meal() -> JarvisManualMeal? {
        guard invalidFields.isEmpty,
              case .success(let kcal) = JarvisNumberInput.decimal(energy, in: Self.energyRange, maxDecimals: 1),
              case .success(let proteinGrams) = grams(protein), case .success(let carbsGrams) = grams(carbs),
              case .success(let fatGrams) = grams(fat), case .success(let fiberGrams) = grams(fiber) else { return nil }
        return JarvisManualMeal(
            idempotencyKey: idempotencyKey, occurredAt: occurredAt, energyKcal: kcal, proteinGrams: proteinGrams,
            name: trimmedName, mealType: mealType, carbsGrams: carbsGrams, fatGrams: fatGrams, fiberGrams: fiberGrams,
            captureMethod: "photo_estimate", confidence: "estimate"
        )
    }
}

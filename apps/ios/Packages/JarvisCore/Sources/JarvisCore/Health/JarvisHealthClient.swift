import Foundation

public enum JarvisHealthSource: String, CaseIterable, Codable, Sendable {
    case metrics = "daily.health.metrics"
    case sleep = "daily.health.sleep"
    case workouts = "daily.health.workouts"
    case workout = "daily.health.workout"
    case heartRate = "daily.health.heart-rate"
    case metricCatalog = "daily.health.metric-catalog"
    case nutritionDays = "daily.nutrition.days"
    case meals = "daily.nutrition.meals"
    case sync = "daily.sync"
    case lifts = "daily.health.lifts"
}

public enum JarvisHistoryMetric: String, Sendable { case training, steps, sleep, nutrition }

public struct JarvisMealLogPage: Decodable, Sendable {
    public struct Meal: Decodable, Identifiable, Sendable {
        public let id: String
        public let name: String
        public let occurredAt: String
        public let mealType: String?
        public let kcal: Double?
        public let protein: Double?
        public let carbs: Double?
        public let fat: Double?
        public let fiber: Double?
        public let confidence: String?
    }

    public struct Cursor: Decodable, Equatable, Sendable {
        public let occurredAt: String
        public let id: String
    }

    public let items: [Meal]
    public let next: Cursor?
}

public struct JarvisMonthlyHistory: Decodable, Sendable {
    public struct Month: Decodable, Identifiable, Sendable {
        public let month: String
        public let days: Int
        public let total: Double
        public let activeKcal: Double?
        public let measuredWorkouts: Int?
        public var id: String { month }
        public var average: Double { total / Double(days) }
    }
    public let months: [Month]
}

public struct JarvisTodayNutritionBudget: Codable, Equatable, Sendable {
    public struct Calories: Codable, Equatable, Sendable {
        public let restingKcal: Double?
        public let activeKcal: Double?
        public let deficitKcal: Double?
        public let eatenKcal: Double?
        public let allowanceKcal: Double?
        public let remainingKcal: Double?
    }

    public let localDate: String
    public let kcal: Calories
}

public struct JarvisHealthCapabilities: Codable, Equatable, Sendable {
    public let version: Int
    public let sources: [String]

    public var availableSources: Set<String> { Set(sources) }
}

public struct JarvisHealthQuery: Encodable, Sendable {
    public let source: JarvisHealthSource
    public let startDate: String?
    public let endDate: String?
    public let metric: String?
    public let workoutId: String?
    public let limit: Int?
    public let cursor: JSONValue?
    public let lastPerExercise: Bool?

    public init(
        source: JarvisHealthSource,
        period: JarvisHealthPeriod? = nil,
        metric: String? = nil,
        workoutId: String? = nil,
        limit: Int? = nil,
        cursor: JSONValue? = nil,
        lastPerExercise: Bool? = nil
    ) throws {
        let periodlessSource = source == .sync || source == .workout || source == .heartRate || source == .lifts
        guard (period == nil) == periodlessSource,
              source == .metrics || source == .heartRate || metric == nil,
              (source == .workout || source == .heartRate) == (workoutId != nil),
              source == .lifts || lastPerExercise == nil,
              limit.map({ (1...(source == .lifts ? 100 : 500)).contains($0) }) ?? true else {
            throw JarvisClientError.invalidRequest
        }
        self.source = source
        startDate = period?.startDate
        endDate = period?.endDate
        self.metric = metric
        self.workoutId = workoutId
        self.limit = limit
        self.cursor = cursor
        self.lastPerExercise = lastPerExercise
    }

    /// Full dashboard and widget histories use up to five pages. A different page size can
    /// return a different history. Keep the existing key for the standard 500-row read.
    public var historyScope: String {
        let scope = ["read", source.rawValue, startDate ?? "-", endDate ?? "-", metric ?? "-"].joined(separator: ":")
        guard let limit, limit != 500 else { return scope }
        return "\(scope):\(limit)"
    }

    func page(after cursor: JSONValue?) throws -> JarvisHealthQuery {
        try JarvisHealthQuery(
            source: source,
            period: startDate.flatMap { start in endDate.flatMap { JarvisHealthPeriod(startDate: start, endDate: $0) } },
            metric: metric,
            workoutId: workoutId,
            limit: limit,
            cursor: cursor,
            lastPerExercise: lastPerExercise
        )
    }
}

public struct JarvisHealthCoverage: Decodable, Sendable {
    public let returned: Int
    public let hasMore: Bool
    public let next: JSONValue?
}

public struct JarvisHealthQueryResult: Decodable, Sendable {
    public let source: String
    public let items: [[String: JSONValue]]
    public let status: String
    public let freshness: [String: JSONValue]?
    public let coverage: JarvisHealthCoverage
}

/// What the Health page keeps from one data read so it can show it again without asking the backend.
public struct JarvisHealthStoredRead: Codable, Equatable, Sendable {
    public let items: [[String: JSONValue]]
    public let hasMore: Bool
    public let freshness: [String: JSONValue]?

    public init(items: [[String: JSONValue]], hasMore: Bool, freshness: [String: JSONValue]?) {
        self.items = items
        self.hasMore = hasMore
        self.freshness = freshness
    }

    public init(_ result: JarvisHealthQueryResult) {
        self.init(items: result.items, hasMore: result.coverage.hasMore, freshness: result.freshness)
    }
}

public struct JarvisHealthTargets: Codable, Equatable, Sendable {
    public let targets: Values

    public struct Values: Codable, Equatable, Sendable {
        public let gymSessionsPerWeek: Double?
        public let runSessionsPerWeek: Double?
        public let dailySteps: Double?
    }
}

public struct JarvisNutritionTargets: Codable, Equatable, Sendable {
    public let targets: Values

    public struct Values: Codable, Equatable, Sendable {
        public let restingKcal: Double?
        public let deficitKcal: Double?
        public let proteinGrams: Double?
    }
}

/// The shared sleep goal (`/health/sleep-target`) behind Settings, Home and Health. nil means no goal is set.
public struct JarvisSleepTarget: Codable, Equatable, Sendable {
    public let targets: Values

    public struct Values: Codable, Equatable, Sendable {
        public let sleepHours: Double?
    }
}

public enum JarvisSleepGoal {
    public static func valid(_ hours: Double?) -> Double? {
        hours.flatMap { $0.isFinite && (0...24).contains($0) ? $0 : nil }
    }

    /// The share of the goal slept. A goal of zero is already reached, so nothing is divided by zero.
    public static func fraction(total: Double, goal: Double?) -> Double {
        guard let goal = valid(goal) else { return 0 }
        return goal > 0 ? total / goal : 1
    }
}

/// The shared sleep goal as Home and Health show it: the server's answer, or the last one read from it.
public struct JarvisSharedSleepGoal: Equatable, Sendable {
    public let hours: Double?
    /// The read failed and the server was never read before, which is not the same as no goal set.
    public let isUnavailable: Bool
    private var withdrawn = false

    public init(hours: Double?, isUnavailable: Bool = false) {
        self.hours = JarvisSleepGoal.valid(hours)
        self.isUnavailable = isUnavailable
    }

    /// nil when the read answered nothing (an empty cache, a cancelled or an overtaken read), which says nothing
    /// about the goal. A read overtaken by a newer change is asked once more.
    public static func read(
        _ repository: JarvisRepository<JarvisSleepTarget>, cacheOnly: Bool = false
    ) async -> JarvisSharedSleepGoal? {
        var read = await repository.resolve(cacheOnly: cacheOnly, revalidate: !cacheOnly)
        if read.superseded { read = await repository.resolve() }
        guard !read.superseded, read.value != nil || read.error != nil else { return nil }
        var answer = Self(hours: read.value?.targets.sleepHours, isUnavailable: read.value == nil)
        if let error = read.error { answer.withdrawn = JarvisReadFailure.withdrawsValue(error) }
        return answer
    }

    /// What to show after another read: no answer changes nothing, and a failure never replaces an answer.
    public static func updated(_ shown: JarvisSharedSleepGoal?, with read: JarvisSharedSleepGoal?) -> JarvisSharedSleepGoal? {
        guard let read else { return shown }
        if read.isUnavailable, !read.withdrawn, let shown, !shown.isUnavailable { return shown }
        return read
    }

    /// Caches a goal the server just saved; `repository` must fetch that saved goal. A read that went out before the
    /// save is dropped, so it cannot put the old goal back.
    public static func keepSaved(_ repository: JarvisRepository<JarvisSleepTarget>) async {
        await repository.invalidate()
        _ = await repository.resolve(force: true)
    }
}

public enum JarvisHealthClientError: Error, Equatable, Sendable {
    case invalidResponse
    case responseTooLarge
    case invalidStream
}

/// One `POST /health/meals` body. Optional fields that are nil are left out of the JSON, so a plain Log meal sends
/// only energy and protein, as before. Replaying the identical body (same key) never saves twice.
public struct JarvisManualMeal: Codable, Equatable, Sendable {
    public let idempotencyKey: UUID
    public let occurredAt: String
    public let energyKcal: Double
    public let proteinGrams: Double?
    public let name: String?
    public let mealType: String?
    public let carbsGrams: Double?
    public let fatGrams: Double?
    public let fiberGrams: Double?
    /// `manual` (the server's default when left out) or `photo_estimate`.
    public let captureMethod: String?
    /// `accurate`, `approximate` or `estimate`; a photo estimate is never `accurate`.
    public let confidence: String?

    public init(energyKcal: Double, proteinGrams: Double? = nil, now: Date = Date()) {
        self.init(idempotencyKey: UUID(), occurredAt: now, energyKcal: energyKcal, proteinGrams: proteinGrams)
    }

    public init(idempotencyKey: UUID, occurredAt: Date, energyKcal: Double, proteinGrams: Double?,
                name: String? = nil, mealType: String? = nil, carbsGrams: Double? = nil, fatGrams: Double? = nil,
                fiberGrams: Double? = nil, captureMethod: String? = nil, confidence: String? = nil) {
        self.idempotencyKey = idempotencyKey
        self.occurredAt = ISO8601DateFormatter().string(from: occurredAt)
        self.energyKcal = energyKcal
        self.proteinGrams = proteinGrams
        self.name = name
        self.mealType = mealType
        self.carbsGrams = carbsGrams
        self.fatGrams = fatGrams
        self.fiberGrams = fiberGrams
        self.captureMethod = captureMethod
        self.confidence = confidence
    }
}

public final class JarvisHealthClient: JarvisHealthSyncSender, Sendable {
    private let client: JarvisClient
    private static let responseLimit = 1024 * 1024

    public init(client: JarvisClient) {
        self.client = client
    }

    /// Sends one batch to the owner-only sync route. The route is idempotent (the same samples are acknowledged,
    /// never stored twice), so the transport may retry it.
    public func send(_ request: JarvisHealthSyncRequest) async throws {
        let response = try await client.performAuthenticatedRequest(
            method: .post,
            path: ["health", "sync"],
            body: try request.encoded(),
            idempotent: true,
            timeout: .seconds(60)
        )
        guard response.statusCode == 200 else {
            throw response.statusCode == 400 ? JarvisHealthSyncError.rejected : JarvisHealthSyncError.unavailable
        }
    }

    public func capabilities() async throws -> JarvisHealthCapabilities {
        let response = try await client.performAuthenticatedRequest(
            method: .get,
            path: ["health", "capabilities"],
            idempotent: true,
            accept: "application/json;version=6"
        )
        return try parseCapabilities(response)
    }

    /// Conditional reads for the repository layer. Validation matches the plain reads.
    public func fetchCapabilities(validator: String?) async throws -> JarvisFetchResult<JarvisHealthCapabilities> {
        try await client.conditionalGet(
            path: ["health", "capabilities"], validator: validator, accept: "application/json;version=6"
        ) { try self.parseCapabilities($0) }
    }

    public func fetchTrainingTargets(validator: String?) async throws -> JarvisFetchResult<JarvisHealthTargets> {
        try await client.conditionalGet(path: ["health", "training-targets"], validator: validator) {
            guard $0.statusCode == 200 else { throw JarvisHealthClientError.invalidResponse }
            return try self.decode($0.body)
        }
    }

    public func fetchSleepTarget(validator: String?) async throws -> JarvisFetchResult<JarvisSleepTarget> {
        try await client.conditionalGet(path: ["health", "sleep-target"], validator: validator) {
            guard $0.statusCode == 200 else { throw JarvisHealthClientError.invalidResponse }
            return try self.decode($0.body)
        }
    }

    public func sleepTarget() async throws -> JarvisSleepTarget {
        let response = try await client.performAuthenticatedRequest(
            method: .get, path: ["health", "sleep-target"], idempotent: true
        )
        guard response.statusCode == 200 else { throw JarvisHealthClientError.invalidResponse }
        return try decode(response.body)
    }

    @discardableResult
    public func saveSleepTarget(_ hours: Double) async throws -> JarvisSleepTarget {
        guard JarvisSleepGoal.valid(hours) != nil else { throw JarvisClientError.invalidRequest }
        let response = try await client.performAuthenticatedRequest(
            method: .patch, path: ["health", "sleep-target"],
            body: try JSONEncoder().encode(["sleepHours": hours]), idempotent: false
        )
        guard response.statusCode == 200 else { throw JarvisHealthClientError.invalidResponse }
        let saved: JarvisSleepTarget = try decode(response.body)
        guard saved.targets.sleepHours == hours else { throw JarvisHealthClientError.invalidResponse }
        return saved
    }

    public func fetchTodayNutritionBudget(validator: String?) async throws -> JarvisFetchResult<JarvisTodayNutritionBudget> {
        try await client.conditionalGet(path: ["health", "nutrition-budget"], validator: validator) {
            guard $0.statusCode == 200 else { throw JarvisHealthClientError.invalidResponse }
            return try self.decode($0.body)
        }
    }

    /// `period` includes `day`, `week` and `month`, ending today in the server's zone.
    public func fetchHealthProgress(period: String, validator: String?) async throws -> JarvisFetchResult<JarvisHealthProgress> {
        try await client.conditionalGet(
            path: ["health", "progress"], queryItems: [URLQueryItem(name: "period", value: period)], validator: validator
        ) {
            guard $0.statusCode == 200 else { throw JarvisHealthClientError.invalidResponse }
            return try self.decode($0.body)
        }
    }

    public func fetchWeeklyAssessment(validator: String?) async throws -> JarvisFetchResult<JarvisHealthWeeklyAssessment> {
        try await client.conditionalGet(path: ["health", "progress", "weekly"], validator: validator) {
            guard $0.statusCode == 200 else { throw JarvisHealthClientError.invalidResponse }
            return try self.decode($0.body)
        }
    }

    public func fetchNutritionTargets(validator: String?) async throws -> JarvisFetchResult<JarvisNutritionTargets> {
        try await client.conditionalGet(path: ["health", "nutrition-targets"], validator: validator) {
            guard $0.statusCode == 200 else { throw JarvisHealthClientError.invalidResponse }
            return try self.decode($0.body)
        }
    }

    private func parseCapabilities(_ response: HTTPResponse) throws -> JarvisHealthCapabilities {
        guard response.statusCode == 200,
              response.body.count <= Self.responseLimit,
              let value = try? JSONDecoder().decode(CapabilityEnvelope.self, from: response.body),
              (value.module == "health" || value.module == "daily"), (1...6).contains(value.version),
              !value.sources.isEmpty, value.sources.count <= 64,
              Set(value.sources).count == value.sources.count else {
            throw JarvisHealthClientError.invalidResponse
        }
        return JarvisHealthCapabilities(version: value.version, sources: value.sources)
    }

    public func saveManualMeal(_ meal: JarvisManualMeal) async throws {
        guard meal.energyKcal.isFinite, meal.energyKcal > 0, meal.energyKcal <= 10_000 else {
            throw JarvisClientError.invalidRequest
        }
        for grams in [meal.proteinGrams, meal.carbsGrams, meal.fatGrams, meal.fiberGrams].compactMap({ $0 })
        where !(0...1000).contains(grams) {
            throw JarvisClientError.invalidRequest
        }
        let response = try await client.performAuthenticatedRequest(
            method: .post, path: ["health", "meals"], body: try JSONEncoder().encode(meal), idempotent: true
        )
        struct Receipt: Decodable {
            let idempotencyKey: UUID
            let energyKcal: Double
            let proteinGrams: Double?
        }
        guard response.statusCode == 200,
              let receipt: Receipt = try? decode(response.body),
              receipt.idempotencyKey == meal.idempotencyKey, receipt.energyKcal == meal.energyKcal,
              receipt.proteinGrams == meal.proteinGrams else {
            throw JarvisHealthClientError.invalidResponse
        }
    }

    /// Scan meal: one JPEG (at most 1,000,000 bytes) becomes an estimate that is not saved. The server runs one
    /// estimate at a time and may take up to 45 seconds, so the request waits 60 seconds and is never retried
    /// automatically (each attempt is a paid model call). Throws `JarvisMealEstimateFailure`.
    public func estimateMeal(jpeg: Data) async throws -> JarvisMealEstimateOutcome {
        guard !jpeg.isEmpty, jpeg.count <= Self.mealPhotoLimit else { throw JarvisMealEstimateFailure.photoRejected }
        let response: HTTPResponse
        do {
            response = try await client.performAuthenticatedRequest(
                method: .post, path: ["health", "meals", "estimate"],
                headers: ["Cache-Control": "no-store"],
                body: try JSONEncoder().encode(["image": jpeg.base64EncodedString()]),
                idempotent: false, timeout: .seconds(60), limitToConfiguredTimeout: false
            )
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw JarvisMealEstimateFailure(error)
        }
        guard response.statusCode == 200 else { throw JarvisMealEstimateFailure.invalidResponse }
        do {
            return try JarvisMealEstimateOutcome.parse(response.body)
        } catch {
            throw JarvisMealEstimateFailure.invalidResponse
        }
    }

    /// The largest photo the estimate route takes, decoded.
    public static let mealPhotoLimit = 1_000_000

    public func mealLog(period: JarvisHealthPeriod?, before: JarvisMealLogPage.Cursor?) async throws -> JarvisMealLogPage {
        var query: [URLQueryItem] = []
        if let period {
            query.append(URLQueryItem(name: "startDate", value: period.startDate))
            query.append(URLQueryItem(name: "endDate", value: period.endDate))
        }
        if let before {
            query.append(URLQueryItem(name: "beforeAt", value: before.occurredAt))
            query.append(URLQueryItem(name: "beforeId", value: before.id))
        }
        let response = try await client.performAuthenticatedRequest(
            method: .get, path: ["health", "meals"], queryItems: query, idempotent: true
        )
        guard response.statusCode == 200 else { throw JarvisHealthClientError.invalidResponse }
        return try decode(response.body)
    }

    public func trainingTargets() async throws -> JarvisHealthTargets {
        let response = try await client.performAuthenticatedRequest(
            method: .get,
            path: ["health", "training-targets"],
            idempotent: true
        )
        guard response.statusCode == 200 else { throw JarvisHealthClientError.invalidResponse }
        return try decode(response.body)
    }

    public func nutritionTargets() async throws -> JarvisNutritionTargets {
        let response = try await client.performAuthenticatedRequest(
            method: .get,
            path: ["health", "nutrition-targets"],
            idempotent: true
        )
        guard response.statusCode == 200 else { throw JarvisHealthClientError.invalidResponse }
        return try decode(response.body)
    }

    /// One explicit capture per call. Retries are user initiated with the same
    /// persisted operation key and text, never an automatic network resend.
    public func captureLift(_ request: JarvisLiftCaptureRequest) async throws -> JarvisLiftCaptureResult {
        guard request.isValid else { throw JarvisClientError.invalidRequest }
        let response = try await client.performAuthenticatedRequest(
            method: .post,
            path: ["health", "lifts", "capture"],
            body: try JSONEncoder().encode(request),
            idempotent: false,
            additionalSuccessStatuses: [410]
        )
        if response.statusCode == 410 {
            struct DeletedEnvelope: Decodable { let code: String }
            let deleted: DeletedEnvelope = try decode(response.body)
            guard deleted.code == "lift_deleted" else { throw JarvisHealthClientError.invalidResponse }
            return .deleted
        }
        guard response.statusCode == 200 || response.statusCode == 201 else {
            throw JarvisHealthClientError.invalidResponse
        }
        let result: JarvisLiftCaptureResult = try decode(response.body)
        // The bridge uses a typed deleted result, but only the authenticated
        // endpoint's specific 410/code pair can establish this terminal state.
        if case .deleted = result { throw JarvisHealthClientError.invalidResponse }
        return result
    }

    @discardableResult
    public func createLift(_ draft: JarvisLiftDraft) async throws -> JarvisVaultState {
        guard draft.isValid else { throw JarvisClientError.invalidRequest }
        let response = try await client.performAuthenticatedRequest(
            method: .post,
            path: ["health", "max-lifts"],
            body: try JSONEncoder().encode(draft),
            idempotent: false
        )
        guard response.statusCode == 200 || response.statusCode == 201 else {
            throw JarvisHealthClientError.invalidResponse
        }
        let result: LiftEnvelope = try decode(response.body)
        guard UUID(uuidString: result.entry.id) != nil else {
            throw JarvisHealthClientError.invalidResponse
        }
        return result.entry.vault ?? .synced
    }

    public func updateLift(id: String, edit: JarvisLiftEdit) async throws {
        guard UUID(uuidString: id) != nil, edit.isValid else { throw JarvisClientError.invalidRequest }
        let response = try await client.performAuthenticatedRequest(
            method: .patch, path: ["health", "max-lifts", id],
            body: try JSONEncoder().encode(edit), idempotent: false
        )
        let result: LiftEnvelope = try decode(response.body)
        guard result.entry.id.lowercased() == id.lowercased() else { throw JarvisHealthClientError.invalidResponse }
    }

    public func deleteLift(id: String) async throws {
        guard UUID(uuidString: id) != nil else { throw JarvisClientError.invalidRequest }
        let response = try await client.performAuthenticatedRequest(
            method: .delete, path: ["health", "max-lifts", id], idempotent: false
        )
        let result: LiftEnvelope = try decode(response.body)
        guard result.entry.id.lowercased() == id.lowercased() else { throw JarvisHealthClientError.invalidResponse }
    }

    private struct LiftEnvelope: Decodable {
        let entry: Entry
        struct Entry: Decodable {
            let id: String
            let vault: JarvisVaultState?
        }
    }

    /// Saves a workout. Repeating the same draft (same idempotency key) returns the saved workout, never a second one.
    public func createWorkout(_ draft: JarvisWorkoutDraft) async throws -> JarvisWorkoutEntry {
        guard draft.isValid else { throw JarvisClientError.invalidRequest }
        let response = try await client.performAuthenticatedRequest(
            method: .post,
            path: ["health", "workouts"],
            body: try JSONEncoder().encode(draft),
            idempotent: false
        )
        guard response.statusCode == 200 || response.statusCode == 201 else {
            throw JarvisHealthClientError.invalidResponse
        }
        let result: WorkoutEnvelope = try decode(response.body)
        guard result.entry.isValid else { throw JarvisHealthClientError.invalidResponse }
        return result.entry
    }

    /// Each occupied metric/year range fits the existing paged Health query.
    public func bodyHistory(matching kind: JarvisHealthLogic.BodyMetric? = nil) async throws -> [[String: JSONValue]] {
        struct Range: Decodable { let metric_name: String; let first_date: String; let last_date: String }
        struct Catalog: Decodable { let ranges: [Range] }

        let response = try await client.performAuthenticatedRequest(method: .get,
            path: ["health", "dashboard-history", "body"], idempotent: true)
        guard response.statusCode == 200 else { throw JarvisHealthClientError.invalidResponse }
        let catalog: Catalog = try decode(response.body)
        var rows: [[String: JSONValue]] = []
        for range in catalog.ranges {
            if let kind, !JarvisHealthLogic.bodyMetricName(range.metric_name, matching: kind) { continue }
            try Task.checkCancellation()
            guard let period = JarvisHealthPeriod(startDate: range.first_date, endDate: range.last_date),
                  period.dayCount <= 366 else { throw JarvisHealthClientError.invalidResponse }
            let query = try JarvisHealthQuery(source: .metrics, period: period, metric: range.metric_name, limit: 500)
            let page = try await queryAll(query)
            guard !page.coverage.hasMore else { throw JarvisHealthClientError.responseTooLarge }
            rows.append(contentsOf: page.items)
        }
        return rows
    }

    public func dashboardHistory(_ metric: JarvisHistoryMetric) async throws -> JarvisMonthlyHistory {
        let response = try await client.performAuthenticatedRequest(method: .get,
            path: ["health", "dashboard-history", metric.rawValue], idempotent: true)
        guard response.statusCode == 200 else { throw JarvisHealthClientError.invalidResponse }
        let history: JarvisMonthlyHistory = try decode(response.body)
        guard history.months.allSatisfy({ $0.days > 0 && $0.total.isFinite }) else {
            throw JarvisHealthClientError.invalidResponse
        }
        return history
    }

    /// Lists recent workouts for the Health and Home pages; `days` is 7, 14 or 30 when set.
    public func recentWorkouts(days: Int? = nil, limit: Int = 50) async throws -> [JarvisWorkoutEntry] {
        guard (1...100).contains(limit), days.map({ [7, 14, 30].contains($0) }) ?? true else {
            throw JarvisClientError.invalidRequest
        }
        return try await workoutsPage(days: days, limit: limit).items
    }

    /// The `days` values `GET /health/workouts` accepts. 90, 182 and 365 and a `limit` above 100 exist only on a server
    /// that also answers `hasMore`; an older one refuses them with 400.
    public static let workoutDays = [7, 14, 30, 90, 182, 365]

    /// One page of saved workouts. `hasMore` is nil when the server does not say (an older one).
    public func workoutsPage(days: Int?, limit: Int) async throws -> JarvisWorkoutPage {
        guard (1...500).contains(limit), days.map({ Self.workoutDays.contains($0) }) ?? true else {
            throw JarvisClientError.invalidRequest
        }
        var query = [URLQueryItem(name: "limit", value: String(limit))]
        if let days { query.append(URLQueryItem(name: "days", value: String(days))) }
        let response = try await client.performAuthenticatedRequest(
            method: .get,
            path: ["health", "workouts"],
            queryItems: query,
            idempotent: true
        )
        guard response.statusCode == 200 else { throw JarvisHealthClientError.invalidResponse }
        let result: JarvisWorkoutPage = try decode(response.body)
        guard result.items.count <= limit, result.items.allSatisfy(\.isValid) else {
            throw JarvisHealthClientError.invalidResponse
        }
        return result
    }

    public func updateWorkout(id: String, edit: JarvisWorkoutEdit) async throws {
        guard UUID(uuidString: id) != nil, edit.isValid else { throw JarvisClientError.invalidRequest }
        let response = try await client.performAuthenticatedRequest(
            method: .patch, path: ["health", "workouts", id],
            body: try JSONEncoder().encode(edit), idempotent: false
        )
        let result: WorkoutEnvelope = try decode(response.body)
        guard result.entry.id.lowercased() == id.lowercased() else { throw JarvisHealthClientError.invalidResponse }
    }

    public func deleteWorkout(id: String) async throws {
        guard UUID(uuidString: id) != nil else { throw JarvisClientError.invalidRequest }
        let response = try await client.performAuthenticatedRequest(
            method: .delete, path: ["health", "workouts", id], idempotent: false
        )
        let result: WorkoutEnvelope = try decode(response.body)
        guard result.entry.id.lowercased() == id.lowercased() else { throw JarvisHealthClientError.invalidResponse }
    }

    /// Earlier exercises for the max-lift write-in field, most recently used first.
    public func exercises(limit: Int = 100) async throws -> [JarvisExerciseSuggestion] {
        guard (1...200).contains(limit) else { throw JarvisClientError.invalidRequest }
        let response = try await client.performAuthenticatedRequest(
            method: .get,
            path: ["health", "exercises"],
            queryItems: [URLQueryItem(name: "limit", value: String(limit))],
            idempotent: true
        )
        guard response.statusCode == 200 else { throw JarvisHealthClientError.invalidResponse }
        struct Envelope: Decodable { let items: [JarvisExerciseSuggestion] }
        let result: Envelope = try decode(response.body)
        return JarvisExerciseList.ordered(result.items)
    }

    private struct WorkoutEnvelope: Decodable { let entry: JarvisWorkoutEntry }

    public func query(_ query: JarvisHealthQuery) async throws -> JarvisHealthQueryResult {
        let body: Data
        do {
            body = try JSONEncoder().encode(query)
        } catch {
            throw JarvisClientError.responseEncodingFailure
        }
        let response = try await client.performAuthenticatedRequest(
            method: .post,
            path: ["health", "query"],
            body: body,
            idempotent: true
        )
        guard response.statusCode == 200 else { throw JarvisHealthClientError.invalidResponse }
        let result: JarvisHealthQueryResult = try decode(response.body)
        guard result.source == query.source.rawValue,
              result.items.count <= (query.limit ?? 1),
              result.coverage.returned == result.items.count,
              result.coverage.hasMore == (result.coverage.next != nil) else {
            throw JarvisHealthClientError.invalidResponse
        }
        return result
    }

    /// A full read for the repository layer. Health reads are POSTs with no validator, so every refresh is a full
    /// read; the freshness window is what spares the backend.
    public func fetchStoredRead(_ query: JarvisHealthQuery) async throws -> JarvisFetchResult<JarvisHealthStoredRead> {
        .modified(JarvisHealthStoredRead(try await queryAll(query)), validator: nil)
    }

    public func queryAll(
        _ query: JarvisHealthQuery,
        maximumPages: Int = 5
    ) async throws -> JarvisHealthQueryResult {
        guard (1...5).contains(maximumPages) else { throw JarvisClientError.invalidRequest }
        var pageQuery = query
        var items: [[String: JSONValue]] = []
        var lastPage: JarvisHealthQueryResult?
        for _ in 0..<maximumPages {
            let page = try await self.query(pageQuery)
            items.append(contentsOf: page.items)
            lastPage = page
            guard page.coverage.hasMore else { break }
            pageQuery = try pageQuery.page(after: page.coverage.next)
        }
        guard let lastPage else { throw JarvisHealthClientError.invalidResponse }
        return JarvisHealthQueryResult(
            source: lastPage.source,
            items: items,
            status: lastPage.coverage.hasMore ? "partial" : lastPage.status,
            freshness: lastPage.freshness,
            coverage: JarvisHealthCoverage(
                returned: items.count,
                hasMore: lastPage.coverage.hasMore,
                next: lastPage.coverage.next
            )
        )
    }

    public func refreshEvents() -> AsyncThrowingStream<Void, any Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                var reconnecting = false
                var retryDelay: Duration = .seconds(1)
                do {
                    while !Task.isCancelled {
                        do {
                            let response = try await client.performChatStream(
                                method: .get,
                                path: ["now", "events"]
                            )
                            guard response.statusCode == 200,
                                  response.header("Content-Type")?.lowercased().contains("text/event-stream") == true else {
                                throw JarvisHealthClientError.invalidStream
                            }
                            // A commit while disconnected has no replay on this stream.
                            if reconnecting { continuation.yield(()) }
                            retryDelay = .seconds(1)
                            var parser = SSEParser()
                            var bytesRead = 0
                            for try await bytes in response.body {
                                try Task.checkCancellation()
                                bytesRead += bytes.count
                                guard bytesRead <= Self.responseLimit else {
                                    throw JarvisHealthClientError.responseTooLarge
                                }
                                for event in parser.append(bytes) {
                                    guard event.data.utf8.count <= 4_096 else {
                                        throw JarvisHealthClientError.invalidStream
                                    }
                                    if event.name == "refresh" || event.name == "now" {
                                        continuation.yield(())
                                    }
                                }
                            }
                            for event in parser.finish() where event.name == "refresh" || event.name == "now" {
                                continuation.yield(())
                            }
                        } catch is CancellationError {
                            throw CancellationError()
                        } catch let error as JarvisClientError {
                            if error == .signInRequired || error == .notOwner ||
                                error == .httpStatus(404) || error == .httpStatus(403) {
                                throw error
                            }
                        } catch let error as JarvisHealthClientError {
                            if error == .invalidStream { throw error }
                        } catch {
                            try Task.checkCancellation()
                        }
                        reconnecting = true
                        try await Task.sleep(for: retryDelay)
                        retryDelay = min(retryDelay * 2, .seconds(30))
                    }
                    continuation.finish()
                } catch is CancellationError {
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    private func decode<Value: Decodable>(_ data: Data) throws -> Value {
        guard data.count <= Self.responseLimit else {
            throw JarvisHealthClientError.responseTooLarge
        }
        guard let value = try? JSONDecoder().decode(Value.self, from: data) else {
            throw JarvisHealthClientError.invalidResponse
        }
        return value
    }
}

private struct CapabilityEnvelope: Decodable {
    let module: String
    let version: Int
    let sources: [String]
}

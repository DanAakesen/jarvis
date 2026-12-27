import Foundation
import Observation

/// Dedicated owner PI model/reasoning configuration returned by `GET /settings/pi` and `PATCH /settings/pi`.
public struct JarvisPiSettingsResponse: Codable, Equatable, Sendable {
    public let model: String
    public let reasoningEffort: String
    public let version: String
    public let models: [String]
    public let reasoningEffortsByModel: [String: [String]]
    /// Only PI's own model on its direct route reports health.
    public let health: JarvisPiBackgroundHealth?

    public init(
        model: String,
        reasoningEffort: String,
        version: String,
        models: [String],
        reasoningEffortsByModel: [String: [String]],
        health: JarvisPiBackgroundHealth? = nil
    ) {
        self.model = model
        self.reasoningEffort = reasoningEffort
        self.version = version
        self.models = models
        self.reasoningEffortsByModel = reasoningEffortsByModel
        self.health = health
    }

    /// Server-advertised models in server order with duplicates removed. Never invents fallback options.
    public var selectableModels: [String] {
        Self.deduplicated(models)
    }

    /// Server-advertised reasoning efforts for `modelName`. Never invents fallback options.
    public func reasoningEfforts(for modelName: String) -> [String] {
        Self.deduplicated(reasoningEffortsByModel[modelName] ?? [])
    }

    public func supports(model modelName: String, reasoningEffort effort: String) -> Bool {
        selectableModels.contains(modelName) && reasoningEfforts(for: modelName).contains(effort)
    }

    private static func deduplicated(_ values: [String]) -> [String] {
        var seen = Set<String>()
        var ordered: [String] = []
        ordered.reserveCapacity(values.count)
        for value in values where seen.insert(value).inserted {
            ordered.append(value)
        }
        return ordered
    }
}

/// Health of PI's own model on its direct route.
public struct JarvisPiBackgroundHealth: Codable, Equatable, Sendable {
    public let status: String
    public let reason: String?
    public let consecutiveFailures: Int
    public let lastSuccessAt: String?
    public let lastFailureAt: String?

    public init(
        status: String,
        reason: String? = nil,
        consecutiveFailures: Int = 0,
        lastSuccessAt: String? = nil,
        lastFailureAt: String? = nil
    ) {
        self.status = status
        self.reason = reason
        self.consecutiveFailures = consecutiveFailures
        self.lastSuccessAt = lastSuccessAt
        self.lastFailureAt = lastFailureAt
    }
}

/// `GET` and `PATCH /settings/pi/background`: PI's own model, or `available: false` while the server has none.
public struct JarvisPiBackgroundSettingsResponse: Decodable, Sendable {
    public let available: Bool
    public let model: String?
    public let reasoningEffort: String?
    public let version: String?
    public let models: [String]?
    public let reasoningEffortsByModel: [String: [String]]?
    public let health: JarvisPiBackgroundHealth?
}

/// Request payload for `PATCH /settings/pi` and `PATCH /settings/pi/background`.
public struct JarvisPiSettingsPatch: Codable, Equatable, Sendable {
    public let model: String
    public let reasoningEffort: String
    public let expectedVersion: String

    public init(model: String, reasoningEffort: String, expectedVersion: String) {
        self.model = model
        self.reasoningEffort = reasoningEffort
        self.expectedVersion = expectedVersion
    }
}

public enum JarvisPiSettingsLogic {
    /// `allowsUnchosen` accepts an empty model or effort: PI's own model before the owner picks one.
    public static func validateResponse(_ response: JarvisPiSettingsResponse, allowsUnchosen: Bool = false) throws {
        func chosen(_ value: String, _ maximumLength: Int) -> Bool {
            (allowsUnchosen && value.isEmpty) || validToken(value, maximumLength: maximumLength)
        }
        guard chosen(response.model, 128),
              chosen(response.reasoningEffort, 64),
              validToken(response.version, maximumLength: 128) else {
            throw JarvisSettingsClientError.invalidResponse
        }
        guard response.models.allSatisfy({ validToken($0, maximumLength: 128) }) else {
            throw JarvisSettingsClientError.invalidResponse
        }
        for (model, efforts) in response.reasoningEffortsByModel {
            guard validToken(model, maximumLength: 128),
                  efforts.allSatisfy({ validToken($0, maximumLength: 64) }) else {
                throw JarvisSettingsClientError.invalidResponse
            }
        }
    }

    /// PI's own model as an ordinary selection. `.notFound` while the server has none (current route or rollback),
    /// so it is handled like the missing route of an older server.
    public static func backgroundSelection(_ response: JarvisPiBackgroundSettingsResponse) throws -> JarvisPiSettingsResponse {
        guard response.available else { throw JarvisSettingsClientError.notFound }
        guard let version = response.version,
              let models = response.models,
              let efforts = response.reasoningEffortsByModel,
              let health = response.health else {
            throw JarvisSettingsClientError.invalidResponse
        }
        let selection = JarvisPiSettingsResponse(
            model: response.model ?? "",
            reasoningEffort: response.reasoningEffort ?? "",
            version: version,
            models: models,
            reasoningEffortsByModel: efforts,
            health: health
        )
        try validateResponse(selection, allowsUnchosen: true)
        return selection
    }

    /// The health line under PI's own model; `time` formats the server's ISO timestamps.
    public static func healthDescription(
        _ health: JarvisPiBackgroundHealth,
        hasModel: Bool,
        language: JarvisAppLanguage = .default,
        time: ((String) -> String)? = nil
    ) -> String {
        func copy(_ key: JarvisSettingsLocalizationKey) -> String {
            JarvisSettingsLocalization.string(key, language: language)
        }
        func at(_ key: JarvisSettingsLocalizationKey, _ value: String) -> String {
            let formatted = time?(value) ?? formattedHealthTime(value, language: language)
            return copy(key).replacingOccurrences(of: "%@", with: formatted)
        }
        switch health.status {
        case "degraded":
            if health.reason == "no_model" { return copy(hasModel ? .piHealthNotOffered : .piHealthNoModel) }
            if health.reason == "model_not_priced" { return copy(.piHealthNotPriced) }
            let count = health.consecutiveFailures
            let failed = count == 1 ? copy(.piHealthOneFailure) : String(format: copy(.piHealthFailures), count)
            guard let last = health.lastFailureAt else { return failed }
            return "\(failed) \(at(.piHealthLastFailure, last))"
        case "ok":
            guard let last = health.lastSuccessAt else { return copy(.piHealthNoProblems) }
            return at(.piHealthLastAnswer, last)
        case "unknown":
            return copy(.piHealthNoAnswer)
        default:
            return copy(.piHealthOff)
        }
    }

    public static func formattedHealthTime(_ value: String, language: JarvisAppLanguage = .default) -> String {
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions.insert(.withFractionalSeconds)
        guard let date = fractional.date(from: value) ?? ISO8601DateFormatter().date(from: value) else { return value }
        return date.formatted(.dateTime.day().month(.abbreviated).hour().minute().locale(language.locale))
    }

    public static func validatePatch(_ patch: JarvisPiSettingsPatch) throws {
        guard validToken(patch.model, maximumLength: 128),
              validToken(patch.reasoningEffort, maximumLength: 64),
              validToken(patch.expectedVersion, maximumLength: 128) else {
            throw JarvisSettingsClientError.invalidRequest
        }
    }

    public static func isCancellation(_ error: Error) -> Bool {
        error is CancellationError || (error as? URLError)?.code == .cancelled
    }

    public static func normalizeError(_ error: Error) -> JarvisSettingsClientError {
        if let settingsError = error as? JarvisSettingsClientError {
            return settingsError
        }
        if let clientError = error as? JarvisClientError {
            switch clientError {
            case .signInRequired: return .signInRequired
            case .notOwner: return .notOwner
            case .rateLimited: return .httpStatus(429)
            case .serviceUnavailable: return .unavailable
            case .networkFailure: return .offline
            case .timedOut: return .timedOut
            case .httpStatus(404): return .notFound
            case .httpStatus(409): return .conflict
            case .httpStatus(let status): return .httpStatus(status)
            default: return .invalidResponse
            }
        }
        return .offline
    }

    public static func isAccessDenied(_ error: JarvisSettingsClientError) -> Bool {
        switch error {
        case .signInRequired, .notOwner, .httpStatus(401), .httpStatus(403):
            return true
        case .serverError(let status, _, _):
            return status == 401 || status == 403
        default:
            return false
        }
    }

    public static func isConflict(_ error: JarvisSettingsClientError) -> Bool {
        switch error {
        case .conflict, .httpStatus(409):
            return true
        case .serverError(let status, _, _):
            return status == 409
        default:
            return false
        }
    }

    /// Explicit missing/unimplemented route statuses (`404`, `405`, `501`). After a verified assignment exists
    /// (manual refresh, `PATCH`, conflict recovery, or unknown-effect readback), only these verified missing-route
    /// statuses may transition to `.unsupported`.
    public static func isMissingRouteStatus(_ error: JarvisSettingsClientError) -> Bool {
        switch error {
        case .notFound:
            return true
        case .httpStatus(let status):
            return status == 404 || status == 405 || status == 501
        case .serverError(let status, _, _):
            return status == 404 || status == 405 || status == 501
        default:
            return false
        }
    }

    /// On initial `GET /settings/pi` before a verified assignment exists, 404/405/501 or non-contract payloads
    /// (HTML/empty/malformed) mean the older backend does not serve the PI settings route yet.
    public static func isUnsupportedOnLoad(_ error: JarvisSettingsClientError) -> Bool {
        if isMissingRouteStatus(error) {
            return true
        }
        switch error {
        case .emptyResponse, .webPageResponse, .invalidResponse:
            return true
        default:
            return false
        }
    }

    /// On `PATCH /settings/pi`, only explicit missing/unimplemented route statuses mean unsupported; empty or
    /// malformed responses after sending a PATCH are treated as unknown-effect and verified via readback.
    public static func isUnsupportedOnSave(_ error: JarvisSettingsClientError) -> Bool {
        isMissingRouteStatus(error)
    }

    public static func isDefiniteRejection(_ error: JarvisSettingsClientError) -> Bool {
        switch error {
        case .invalidRequest:
            return true
        case .httpStatus(let status):
            return status == 400 || status == 422
        case .serverError(let status, _, _):
            return status == 400 || status == 422
        default:
            return false
        }
    }

    private static func validToken(_ value: String, maximumLength: Int) -> Bool {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed == value, value.utf16.count <= maximumLength else {
            return false
        }
        return !value.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7F })
    }
}

/// Manages dedicated owner PI model & reasoning effort settings (`GET/PATCH /settings/pi`).
///
/// - Displays the server-verified assignment separately from locally staged choices.
/// - Restricts reasoning effort strictly to `reasoningEffortsByModel[stagedModel]` (no hardcoded lists).
/// - Saves the `(model, reasoningEffort, expectedVersion)` pair only on explicit user request (`save()`).
/// - Never writes defaults on load, model change, disappear, or backgrounding.
/// - On `409` conflict, refreshes via `GET /settings/pi` without auto-retrying `PATCH`.
/// - On unknown-effect `PATCH` failures (network drop, timeout, 5xx, malformed response), performs a single
///   readback `GET /settings/pi` without retrying `PATCH`.
@MainActor @Observable
public final class JarvisPiSettingsModel {
    public enum LoadState: Equatable, Sendable {
        case idle
        case loading
        case loaded
        case unsupported
        case denied
        case failed(JarvisSettingsClientError)
    }

    public enum SaveOutcome: Equatable, Sendable {
        case none
        case saved(Date)
        case confirmedByReadback(Date)
        case conflictRefreshed(alreadyMatches: Bool)
        case conflictRefreshFailed
        case reconciledDifferentAfterUnknownEffect
        case notAppliedAfterUnknownEffect
        case unknownEffectUnverified
        case rejected(String?)
        case unsupported
        case readOnly
    }

    public typealias Loader = @Sendable () async throws -> JarvisPiSettingsResponse
    public typealias Saver = @Sendable (JarvisPiSettingsPatch) async throws -> JarvisPiSettingsResponse

    public private(set) var loadState: LoadState = .idle
    public private(set) var saved: JarvisPiSettingsResponse?
    public private(set) var stagedModel: String = ""
    public private(set) var stagedReasoningEffort: String = ""
    public private(set) var isLoading = false
    public private(set) var isSaving = false
    public private(set) var readOnly = false
    public private(set) var needsRefresh = false
    public private(set) var refreshError: JarvisSettingsClientError?
    public private(set) var saveOutcome: SaveOutcome = .none
    /// A staged change was discarded because the server stopped offering this selection.
    public private(set) var droppedStagedChange = false

    @ObservationIgnored private let loader: Loader?
    @ObservationIgnored private let saver: Saver?
    @ObservationIgnored private let onFailure: @MainActor (Error) -> Void
    @ObservationIgnored private let onSaved: @MainActor () -> Void
    @ObservationIgnored private let now: @Sendable () -> Date
    @ObservationIgnored private var completedSaves = 0

    public init(
        client: JarvisSettingsClient?,
        onFailure: @escaping @MainActor (Error) -> Void = { _ in },
        onSaved: @escaping @MainActor () -> Void = {},
        now: @escaping @Sendable () -> Date = Date.init
    ) {
        if let client {
            self.loader = { try await client.loadPiSettings() }
            self.saver = { patch in try await client.savePiSettings(patch) }
        } else {
            self.loader = nil
            self.saver = nil
        }
        self.onFailure = onFailure
        self.onSaved = onSaved
        self.now = now
    }

    public init(
        loader: Loader?,
        saver: Saver?,
        onFailure: @escaping @MainActor (Error) -> Void = { _ in },
        onSaved: @escaping @MainActor () -> Void = {},
        now: @escaping @Sendable () -> Date = Date.init
    ) {
        self.loader = loader
        self.saver = saver
        self.onFailure = onFailure
        self.onSaved = onSaved
        self.now = now
    }

    // Only an explicit available=false confirms shared routing. A failed GET cannot establish it.
    private struct SharedAssignment: Error {}
    public private(set) var sharesChatAssignment = false

    /// PI's own model on its direct route. Reads `.unsupported` while the server has none.
    public static func background(
        client: JarvisSettingsClient?,
        onFailure: @escaping @MainActor (Error) -> Void = { _ in }
    ) -> JarvisPiSettingsModel {
        guard let client else { return JarvisPiSettingsModel(loader: nil, saver: nil, onFailure: onFailure) }
        return JarvisPiSettingsModel(
            loader: {
                let response = try await client.loadPiBackgroundResponse()
                guard response.available else { throw SharedAssignment() }
                return try JarvisPiSettingsLogic.backgroundSelection(response)
            },
            saver: { patch in try await client.savePiBackgroundSettings(patch) },
            onFailure: onFailure
        )
    }

    private func dropSelection(shared: Bool = false) {
        sharesChatAssignment = shared
        droppedStagedChange = droppedStagedChange || hasStagedChanges
        saved = nil
        stagedModel = ""
        stagedReasoningEffort = ""
        needsRefresh = false
        refreshError = nil
        loadState = .unsupported
        saveOutcome = .unsupported
    }

    public var availableModels: [String] {
        saved?.selectableModels ?? []
    }

    public var availableReasoningEfforts: [String] {
        guard let saved, !stagedModel.isEmpty else { return [] }
        return saved.reasoningEfforts(for: stagedModel)
    }

    public var isModelStaged: Bool {
        guard let saved else { return false }
        return stagedModel != saved.model
    }

    public var isReasoningStaged: Bool {
        guard let saved else { return false }
        return stagedReasoningEffort != saved.reasoningEffort
    }

    public var hasStagedChanges: Bool {
        isModelStaged || isReasoningStaged
    }

    public var isStagedPairValid: Bool {
        guard let saved else { return false }
        return saved.supports(model: stagedModel, reasoningEffort: stagedReasoningEffort)
    }

    public var canSave: Bool {
        saver != nil
            && saved != nil
            && !isLoading
            && !isSaving
            && !readOnly
            && !needsRefresh
            && hasStagedChanges
            && isStagedPairValid
    }

    public var isShowingLastKnownAssignment: Bool {
        saved != nil && (needsRefresh || refreshError != nil)
    }

    public func load(force: Bool = false) async {
        guard let loader else {
            if saved == nil {
                loadState = .unsupported
            }
            return
        }
        if isSaving || isLoading { return }
        if !force, saved != nil { return }

        let saveEpochAtStart = completedSaves
        let previousRefreshError = refreshError
        let previousLoadState = loadState
        isLoading = true
        sharesChatAssignment = false
        refreshError = nil
        if saved == nil {
            loadState = .loading
        }
        defer { isLoading = false }

        do {
            let fresh = try await loader()
            guard saveEpochAtStart == completedSaves, !isSaving else { return }
            let previousVersion = saved?.version
            let hadStagedChanges = hasStagedChanges
            let shouldSyncDraft = saved == nil
                || needsRefresh
                || !hadStagedChanges
                || previousVersion != fresh.version
                || !fresh.supports(model: stagedModel, reasoningEffort: stagedReasoningEffort)

            saved = fresh
            loadState = .loaded
            readOnly = false
            needsRefresh = false
            refreshError = nil
            droppedStagedChange = false
            if shouldSyncDraft {
                stagedModel = fresh.model
                stagedReasoningEffort = fresh.reasoningEffort
            }
            switch saveOutcome {
            case .conflictRefreshFailed, .unknownEffectUnverified, .unsupported, .readOnly:
                saveOutcome = .none
            default:
                break
            }
        } catch let error where JarvisPiSettingsLogic.isCancellation(error) {
            guard saveEpochAtStart == completedSaves, !isSaving else { return }
            refreshError = previousRefreshError
            if saved == nil, loadState == .loading {
                loadState = previousLoadState == .loading ? .idle : previousLoadState
            }
        } catch {
            guard saveEpochAtStart == completedSaves, !isSaving else { return }
            if error is SharedAssignment {
                dropSelection(shared: true)
                return
            }
            let settingsError = JarvisPiSettingsLogic.normalizeError(error)
            if JarvisPiSettingsLogic.isAccessDenied(settingsError) {
                readOnly = true
                if saved == nil {
                    loadState = .denied
                } else {
                    refreshError = settingsError
                }
                onFailure(settingsError)
            } else if saved == nil
                ? JarvisPiSettingsLogic.isUnsupportedOnLoad(settingsError)
                : JarvisPiSettingsLogic.isMissingRouteStatus(settingsError) {
                dropSelection()
            } else {
                if saved == nil {
                    loadState = .failed(settingsError)
                } else {
                    refreshError = settingsError
                }
                onFailure(settingsError)
            }
        }
    }

    /// Stages a model choice locally and restricts the staged reasoning effort to that model's server-advertised
    /// efforts. Never triggers a network write.
    public func selectModel(_ model: String) {
        guard let saved, !isSaving, !readOnly, !needsRefresh,
              saved.selectableModels.contains(model) else { return }
        stagedModel = model
        let allowedEfforts = saved.reasoningEfforts(for: model)
        if !allowedEfforts.contains(stagedReasoningEffort) {
            if model == saved.model, allowedEfforts.contains(saved.reasoningEffort) {
                stagedReasoningEffort = saved.reasoningEffort
            } else {
                stagedReasoningEffort = allowedEfforts.first ?? ""
            }
        }
        if saveOutcome != .none {
            saveOutcome = .none
        }
    }

    /// Stages a reasoning effort locally if allowed for the currently staged model. Never triggers a network write.
    public func selectReasoningEffort(_ effort: String) {
        guard let saved, !isSaving, !readOnly, !needsRefresh,
              saved.reasoningEfforts(for: stagedModel).contains(effort) else { return }
        stagedReasoningEffort = effort
        if saveOutcome != .none {
            saveOutcome = .none
        }
    }

    /// Reverts locally staged choices back to the verified server assignment without writing.
    /// Blocked while `needsRefresh` or `readOnly` is active so Reset cannot imply stale saved data is current.
    public func discardStagedChanges() {
        guard let saved, !isSaving, !readOnly, !needsRefresh else { return }
        stagedModel = saved.model
        stagedReasoningEffort = saved.reasoningEffort
        if case .rejected = saveOutcome {
            saveOutcome = .none
        } else if saveOutcome == .notAppliedAfterUnknownEffect {
            saveOutcome = .none
        }
    }

    /// Explicitly saves the staged `(model, reasoningEffort)` pair using optimistic concurrency (`expectedVersion`).
    /// Never retries `PATCH /settings/pi` automatically.
    public func save() async {
        guard canSave, let currentSaved = saved, let saver else { return }
        let patch = JarvisPiSettingsPatch(
            model: stagedModel,
            reasoningEffort: stagedReasoningEffort,
            expectedVersion: currentSaved.version
        )
        isSaving = true
        refreshError = nil
        saveOutcome = .none
        defer { isSaving = false }

        do {
            let fresh = try await saver(patch)
            guard fresh.model == patch.model, fresh.reasoningEffort == patch.reasoningEffort else {
                await reconcileAfterUnknownEffect(attempted: patch)
                return
            }
            completedSaves += 1
            saved = fresh
            stagedModel = fresh.model
            stagedReasoningEffort = fresh.reasoningEffort
            loadState = .loaded
            readOnly = false
            needsRefresh = false
            refreshError = nil
            saveOutcome = .saved(now())
            onSaved()
        } catch let error where JarvisPiSettingsLogic.isCancellation(error) {
            needsRefresh = true
            saveOutcome = .unknownEffectUnverified
        } catch {
            let settingsError = JarvisPiSettingsLogic.normalizeError(error)
            if JarvisPiSettingsLogic.isAccessDenied(settingsError) {
                readOnly = true
                stagedModel = currentSaved.model
                stagedReasoningEffort = currentSaved.reasoningEffort
                saveOutcome = .readOnly
                onFailure(settingsError)
            } else if JarvisPiSettingsLogic.isUnsupportedOnSave(settingsError) {
                dropSelection()
            } else if JarvisPiSettingsLogic.isConflict(settingsError) {
                await reconcileAfterConflict(attempted: patch)
            } else if JarvisPiSettingsLogic.isDefiniteRejection(settingsError) {
                saveOutcome = .rejected(settingsError.serverMessage)
            } else {
                await reconcileAfterUnknownEffect(attempted: patch)
            }
        }
    }

    private func reconcileAfterConflict(attempted: JarvisPiSettingsPatch) async {
        guard let loader else {
            needsRefresh = true
            saveOutcome = .conflictRefreshFailed
            return
        }
        do {
            let fresh = try await loader()
            completedSaves += 1
            saved = fresh
            stagedModel = fresh.model
            stagedReasoningEffort = fresh.reasoningEffort
            loadState = .loaded
            readOnly = false
            needsRefresh = false
            refreshError = nil
            let alreadyMatches = fresh.model == attempted.model && fresh.reasoningEffort == attempted.reasoningEffort
            saveOutcome = .conflictRefreshed(alreadyMatches: alreadyMatches)
        } catch let error where JarvisPiSettingsLogic.isCancellation(error) {
            needsRefresh = true
            saveOutcome = .conflictRefreshFailed
        } catch {
            if error is SharedAssignment {
                dropSelection(shared: true)
                return
            }
            let readbackError = JarvisPiSettingsLogic.normalizeError(error)
            if JarvisPiSettingsLogic.isAccessDenied(readbackError) {
                readOnly = true
                needsRefresh = true
                refreshError = readbackError
                saveOutcome = .readOnly
                onFailure(readbackError)
            } else if JarvisPiSettingsLogic.isMissingRouteStatus(readbackError) {
                dropSelection()
            } else {
                needsRefresh = true
                refreshError = readbackError
                saveOutcome = .conflictRefreshFailed
                onFailure(readbackError)
            }
        }
    }

    private func reconcileAfterUnknownEffect(attempted: JarvisPiSettingsPatch) async {
        guard let loader else {
            needsRefresh = true
            saveOutcome = .unknownEffectUnverified
            return
        }
        do {
            let fresh = try await loader()
            completedSaves += 1
            saved = fresh
            loadState = .loaded
            readOnly = false
            needsRefresh = false
            refreshError = nil
            if fresh.model == attempted.model && fresh.reasoningEffort == attempted.reasoningEffort {
                stagedModel = fresh.model
                stagedReasoningEffort = fresh.reasoningEffort
                saveOutcome = .confirmedByReadback(now())
                onSaved()
            } else if fresh.version != attempted.expectedVersion {
                stagedModel = fresh.model
                stagedReasoningEffort = fresh.reasoningEffort
                saveOutcome = .reconciledDifferentAfterUnknownEffect
            } else {
                if !fresh.supports(model: stagedModel, reasoningEffort: stagedReasoningEffort) {
                    stagedModel = fresh.model
                    stagedReasoningEffort = fresh.reasoningEffort
                }
                saveOutcome = .notAppliedAfterUnknownEffect
            }
        } catch let error where JarvisPiSettingsLogic.isCancellation(error) {
            needsRefresh = true
            saveOutcome = .unknownEffectUnverified
        } catch {
            if error is SharedAssignment {
                dropSelection(shared: true)
                return
            }
            let readbackError = JarvisPiSettingsLogic.normalizeError(error)
            if JarvisPiSettingsLogic.isAccessDenied(readbackError) {
                readOnly = true
                needsRefresh = true
                refreshError = readbackError
                saveOutcome = .readOnly
                onFailure(readbackError)
            } else if JarvisPiSettingsLogic.isMissingRouteStatus(readbackError) {
                dropSelection()
            } else {
                needsRefresh = true
                refreshError = readbackError
                saveOutcome = .unknownEffectUnverified
                onFailure(readbackError)
            }
        }
    }
}

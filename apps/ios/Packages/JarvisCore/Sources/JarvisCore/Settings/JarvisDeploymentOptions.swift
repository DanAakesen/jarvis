import Foundation

/// Contract types and pure validation/selection rules for Owner Foundry deployment discovery, provisioning, and edits (#2586).
/// Omitted metadata fields mean unknown or unsupported — never zero and never permission.

public enum JarvisDeploymentEditableField: String, Codable, CaseIterable, Hashable, Sendable {
    case capacity
    case version
    case versionUpgradeOption
    case raiPolicyName
}

public struct JarvisDeploymentCatalogSKU: Codable, Equatable, Sendable, Identifiable {
    public let sku: String
    public let minCapacity: Int?
    public let maxCapacity: Int?
    public let capacityStep: Int?
    public let defaultCapacity: Int?
    public let availableCapacity: Int?
    public let quotaRemaining: Int?
    public let regions: [String]?
    public let versionUpgradeOptions: [String]?
    public let supportsContentFilter: Bool?

    public var id: String { sku }

    public init(
        sku: String,
        minCapacity: Int? = nil,
        maxCapacity: Int? = nil,
        capacityStep: Int? = nil,
        defaultCapacity: Int? = nil,
        availableCapacity: Int? = nil,
        quotaRemaining: Int? = nil,
        regions: [String]? = nil,
        versionUpgradeOptions: [String]? = nil,
        supportsContentFilter: Bool? = nil
    ) {
        self.sku = sku
        self.minCapacity = minCapacity
        self.maxCapacity = maxCapacity
        self.capacityStep = capacityStep
        self.defaultCapacity = defaultCapacity
        self.availableCapacity = availableCapacity
        self.quotaRemaining = quotaRemaining
        self.regions = regions
        self.versionUpgradeOptions = versionUpgradeOptions
        self.supportsContentFilter = supportsContentFilter
    }
}

public struct JarvisDeploymentCatalogModel: Codable, Equatable, Sendable, Identifiable {
    public let model: String
    public let version: String
    public let format: String
    public let isDefaultVersion: Bool
    public let skus: [JarvisDeploymentCatalogSKU]
    public let capabilities: [String]?

    public var id: String { "\(model)::\(version)" }

    public init(
        model: String,
        version: String,
        format: String,
        isDefaultVersion: Bool,
        skus: [JarvisDeploymentCatalogSKU],
        capabilities: [String]? = nil
    ) {
        self.model = model
        self.version = version
        self.format = format
        self.isDefaultVersion = isDefaultVersion
        self.skus = skus
        self.capabilities = capabilities
    }

    private enum CodingKeys: String, CodingKey {
        case model, version, format, isDefaultVersion, skus, capabilities
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        model = try container.decode(String.self, forKey: .model)
        version = try container.decode(String.self, forKey: .version)
        format = try container.decodeIfPresent(String.self, forKey: .format) ?? ""
        isDefaultVersion = try container.decodeIfPresent(Bool.self, forKey: .isDefaultVersion) ?? false
        skus = try container.decodeIfPresent([JarvisDeploymentCatalogSKU].self, forKey: .skus) ?? []
        capabilities = try container.decodeIfPresent([String].self, forKey: .capabilities)
    }
}

public struct JarvisManagedDeployment: Codable, Equatable, Sendable, Identifiable {
    public let name: String
    public let model: String
    public let version: String
    public let sku: String
    public let capacity: Int
    public let provisioningState: String
    public let versionUpgradeOption: String?
    public let raiPolicyName: String?
    public let editableFields: [String]
    public let capabilities: [String]?
    public let activeRoles: [String]?
    public let inUse: Bool?

    public var id: String { name }

    public var isSucceeded: Bool {
        provisioningState.trimmingCharacters(in: .whitespacesAndNewlines)
            .caseInsensitiveCompare("Succeeded") == .orderedSame
    }

    public var editableFieldSet: Set<JarvisDeploymentEditableField> {
        Set(editableFields.compactMap(JarvisDeploymentEditableField.init(rawValue:)))
    }

    public var isProtectedFromRemoval: Bool {
        inUse == true || !(activeRoles ?? []).isEmpty
    }

    public init(
        name: String,
        model: String,
        version: String,
        sku: String,
        capacity: Int,
        provisioningState: String,
        versionUpgradeOption: String? = nil,
        raiPolicyName: String? = nil,
        editableFields: [String] = [],
        capabilities: [String]? = nil,
        activeRoles: [String]? = nil,
        inUse: Bool? = nil
    ) {
        self.name = name
        self.model = model
        self.version = version
        self.sku = sku
        self.capacity = capacity
        self.provisioningState = provisioningState
        self.versionUpgradeOption = versionUpgradeOption
        self.raiPolicyName = raiPolicyName
        self.editableFields = editableFields
        self.capabilities = capabilities
        self.activeRoles = activeRoles
        self.inUse = inUse
    }

    private enum CodingKeys: String, CodingKey {
        case name, model, version, sku, capacity, provisioningState, versionUpgradeOption, raiPolicyName, editableFields
        case capabilities, activeRoles, inUse
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        name = try container.decode(String.self, forKey: .name)
        model = try container.decode(String.self, forKey: .model)
        version = try container.decode(String.self, forKey: .version)
        sku = try container.decode(String.self, forKey: .sku)
        capacity = try container.decode(Int.self, forKey: .capacity)
        provisioningState = try container.decode(String.self, forKey: .provisioningState)
        versionUpgradeOption = try container.decodeIfPresent(String.self, forKey: .versionUpgradeOption)
        raiPolicyName = try container.decodeIfPresent(String.self, forKey: .raiPolicyName)
        editableFields = try container.decodeIfPresent([String].self, forKey: .editableFields) ?? []
        capabilities = try container.decodeIfPresent([String].self, forKey: .capabilities)
        activeRoles = try container.decodeIfPresent([String].self, forKey: .activeRoles)
        inUse = try container.decodeIfPresent(Bool.self, forKey: .inUse)
    }
}

public struct JarvisDeploymentOptionsResponse: Codable, Equatable, Sendable {
    public static let supportedSchemaVersion = 1

    public let schemaVersion: Int
    public let region: String?
    public let models: [JarvisDeploymentCatalogModel]
    public let contentFilters: [String]?
    public let deployments: [JarvisManagedDeployment]

    public init(
        schemaVersion: Int = 1,
        region: String? = nil,
        models: [JarvisDeploymentCatalogModel] = [],
        contentFilters: [String]? = nil,
        deployments: [JarvisManagedDeployment] = []
    ) {
        self.schemaVersion = schemaVersion
        self.region = region
        self.models = models
        self.contentFilters = contentFilters
        self.deployments = deployments
    }

    private enum CodingKeys: String, CodingKey {
        case schemaVersion, region, models, contentFilters, deployments
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        schemaVersion = try container.decode(Int.self, forKey: .schemaVersion)
        region = try container.decodeIfPresent(String.self, forKey: .region)
        models = try container.decodeIfPresent([JarvisDeploymentCatalogModel].self, forKey: .models) ?? []
        contentFilters = try container.decodeIfPresent([String].self, forKey: .contentFilters)
        deployments = try container.decodeIfPresent([JarvisManagedDeployment].self, forKey: .deployments) ?? []
    }
}

public struct JarvisDeploymentDetailedRequest: Equatable, Sendable, Encodable {
    public let model: String
    public let version: String
    public let sku: String
    public let capacity: Int
    public let versionUpgradeOption: String?
    public let raiPolicyName: String?

    public init(
        model: String,
        version: String,
        sku: String,
        capacity: Int,
        versionUpgradeOption: String? = nil,
        raiPolicyName: String? = nil
    ) {
        self.model = model
        self.version = version
        self.sku = sku
        self.capacity = capacity
        self.versionUpgradeOption = versionUpgradeOption
        self.raiPolicyName = raiPolicyName
    }

    private enum CodingKeys: String, CodingKey {
        case model, version, sku, capacity, versionUpgradeOption, raiPolicyName
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(model, forKey: .model)
        try container.encode(version, forKey: .version)
        try container.encode(sku, forKey: .sku)
        try container.encode(capacity, forKey: .capacity)
        if let upgrade = versionUpgradeOption?.trimmingCharacters(in: .whitespacesAndNewlines), !upgrade.isEmpty {
            try container.encode(upgrade, forKey: .versionUpgradeOption)
        }
        if let policy = raiPolicyName?.trimmingCharacters(in: .whitespacesAndNewlines), !policy.isEmpty {
            try container.encode(policy, forKey: .raiPolicyName)
        }
    }
}

public struct JarvisDeploymentPatch: Equatable, Sendable {
    public var capacity: Int?
    public var version: String?
    public var versionUpgradeOption: String?
    public var raiPolicyName: String?

    public init(
        capacity: Int? = nil,
        version: String? = nil,
        versionUpgradeOption: String? = nil,
        raiPolicyName: String? = nil
    ) {
        self.capacity = capacity
        self.version = version
        self.versionUpgradeOption = versionUpgradeOption
        self.raiPolicyName = raiPolicyName
    }

    public var requestedFields: Set<JarvisDeploymentEditableField> {
        var fields: Set<JarvisDeploymentEditableField> = []
        if capacity != nil { fields.insert(.capacity) }
        if version != nil { fields.insert(.version) }
        if versionUpgradeOption != nil { fields.insert(.versionUpgradeOption) }
        if raiPolicyName != nil { fields.insert(.raiPolicyName) }
        return fields
    }

    /// Validates that the patch is nonempty, valid, and contains only fields advertised in `editableFields`.
    public func validatedPayload(allowing editableFields: [String]) throws -> JarvisDeploymentPatchPayload {
        let allowed = Set(editableFields.compactMap(JarvisDeploymentEditableField.init(rawValue:)))
        return try validatedPayload(allowing: allowed)
    }

    /// Validates that the patch is nonempty, valid, and contains only fields advertised in `allowed`.
    public func validatedPayload(allowing allowed: Set<JarvisDeploymentEditableField>) throws -> JarvisDeploymentPatchPayload {
        let requested = requestedFields
        guard !requested.isEmpty, requested.isSubset(of: allowed) else {
            throw JarvisSettingsClientError.invalidRequest
        }
        if let capacity, !(1...100_000).contains(capacity) {
            throw JarvisSettingsClientError.invalidRequest
        }
        let cleanedVersion: String?
        if let version {
            let trimmed = version.trimmingCharacters(in: .whitespacesAndNewlines)
            guard JarvisDeploymentOptionsLogic.validVersion(trimmed) else {
                throw JarvisSettingsClientError.invalidRequest
            }
            cleanedVersion = trimmed
        } else {
            cleanedVersion = nil
        }
        let cleanedUpgrade: String?
        if let versionUpgradeOption {
            let trimmed = versionUpgradeOption.trimmingCharacters(in: .whitespacesAndNewlines)
            guard JarvisDeploymentOptionsLogic.validOptionalToken(trimmed) else {
                throw JarvisSettingsClientError.invalidRequest
            }
            cleanedUpgrade = trimmed
        } else {
            cleanedUpgrade = nil
        }
        let cleanedPolicy: String?
        if let raiPolicyName {
            let trimmed = raiPolicyName.trimmingCharacters(in: .whitespacesAndNewlines)
            guard JarvisDeploymentOptionsLogic.validOptionalToken(trimmed) else {
                throw JarvisSettingsClientError.invalidRequest
            }
            cleanedPolicy = trimmed
        } else {
            cleanedPolicy = nil
        }
        return JarvisDeploymentPatchPayload(
            capacity: capacity,
            version: cleanedVersion,
            versionUpgradeOption: cleanedUpgrade,
            raiPolicyName: cleanedPolicy
        )
    }
}

public struct JarvisDeploymentPatchPayload: Equatable, Sendable, Encodable {
    public let capacity: Int?
    public let version: String?
    public let versionUpgradeOption: String?
    public let raiPolicyName: String?

    private enum CodingKeys: String, CodingKey {
        case capacity, version, versionUpgradeOption, raiPolicyName
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeIfPresent(capacity, forKey: .capacity)
        try container.encodeIfPresent(version, forKey: .version)
        try container.encodeIfPresent(versionUpgradeOption, forKey: .versionUpgradeOption)
        try container.encodeIfPresent(raiPolicyName, forKey: .raiPolicyName)
    }
}

public enum JarvisDeploymentOptionsLogic {
    public static func validModelName(_ model: String) -> Bool {
        model == model.trimmingCharacters(in: .whitespacesAndNewlines) &&
            !model.isEmpty &&
            model.utf8.count <= 128 &&
            !model.unicodeScalars.contains(where: { $0.value < 0x20 })
    }

    public static func validVersion(_ version: String) -> Bool {
        matches(version, pattern: #"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$"#)
    }

    public static func validOptionalToken(_ value: String) -> Bool {
        !value.isEmpty &&
            value == value.trimmingCharacters(in: .whitespacesAndNewlines) &&
            value.utf8.count <= 128 &&
            !value.unicodeScalars.contains(where: { $0.value < 0x20 })
    }

    public static func validDetailedRequest(_ request: JarvisDeploymentDetailedRequest) -> Bool {
        guard JarvisSettingsLogic.validDeploymentInput(
            model: request.model,
            version: request.version,
            sku: request.sku,
            capacity: request.capacity
        ) else {
            return false
        }
        if let upgrade = request.versionUpgradeOption {
            let trimmed = upgrade.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty, !validOptionalToken(trimmed) { return false }
        }
        if let policy = request.raiPolicyName {
            let trimmed = policy.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty, !validOptionalToken(trimmed) { return false }
        }
        return true
    }

    /// Validates a typed capacity against optional SKU bounds. Omitted bounds mean unknown, never zero.
    public static func validCapacity(_ capacity: Int, for sku: JarvisDeploymentCatalogSKU?) -> Bool {
        guard (1...100_000).contains(capacity) else { return false }
        guard let sku else { return true }
        if let min = sku.minCapacity, capacity < min { return false }
        if let max = sku.maxCapacity, capacity > max { return false }
        if let step = sku.capacityStep, step > 1 {
            let base = sku.minCapacity ?? 0
            if (capacity - base) % step != 0 { return false }
        }
        return true
    }

    /// True only when the SKU explicitly advertises `supportsContentFilter == true` and filter names exist.
    public static func supportsContentFilters(
        sku: JarvisDeploymentCatalogSKU?,
        contentFilters: [String]?
    ) -> Bool {
        sku?.supportsContentFilter == true && !(contentFilters ?? []).isEmpty
    }

    /// Roles backed by Foundry ARM deployments (`apps/backend/src/core/model-catalog.ts`).
    /// Non-Foundry roles (`codex`, `image`, `copilot`, and other external providers) keep
    /// server-provided options untouched even when some model names overlap Foundry deployments.
    public static let foundryBackedRoles: Set<String> = ["chat", "vision", "voice", "embedding"]

    public static func isFoundryBackedRole(_ role: String) -> Bool {
        foundryBackedRoles.contains(role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
    }

    /// Builds and validates a detailed deployment request payload.
    /// When `GET /models/deployment-options` is unavailable, legacy `POST /models/deployments`
    /// only accepts `model`, `version`, `sku`, and `capacity`, so optional upgrade and
    /// content-filter fields are omitted from the outgoing payload without clearing draft text.
    public static func makeDetailedRequest(
        model: String,
        version: String,
        sku: String,
        capacity: Int,
        versionUpgradeOption: String? = nil,
        raiPolicyName: String? = nil,
        optionsUnavailable: Bool,
        catalogSKU: JarvisDeploymentCatalogSKU? = nil,
        availableContentFilters: [String]? = nil
    ) -> JarvisDeploymentDetailedRequest? {
        let trimmedModel = model.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedVersion = version.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedSKU = sku.trimmingCharacters(in: .whitespacesAndNewlines)
        if !optionsUnavailable, let catalogSKU {
            guard validCapacity(capacity, for: catalogSKU) else {
                return nil
            }
        }

        let allowedUpgrade: String?
        let allowedFilter: String?
        if optionsUnavailable {
            allowedUpgrade = nil
            allowedFilter = nil
        } else {
            if let advertised = catalogSKU?.versionUpgradeOptions, !advertised.isEmpty {
                let trimmed = (versionUpgradeOption ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                allowedUpgrade = (!trimmed.isEmpty && advertised.contains(trimmed)) ? trimmed : nil
            } else {
                allowedUpgrade = nil
            }
            if supportsContentFilters(sku: catalogSKU, contentFilters: availableContentFilters),
               let filters = availableContentFilters {
                let trimmed = (raiPolicyName ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                allowedFilter = (!trimmed.isEmpty && filters.contains(trimmed)) ? trimmed : nil
            } else {
                allowedFilter = nil
            }
        }

        let draft = JarvisDeploymentDetailedRequest(
            model: trimmedModel,
            version: trimmedVersion,
            sku: trimmedSKU,
            capacity: capacity,
            versionUpgradeOption: allowedUpgrade,
            raiPolicyName: allowedFilter
        )
        return validDetailedRequest(draft) ? draft : nil
    }

    /// Role-aware model filtering for `/settings` role pickers (`options.roles` / `options.jarvisModels`).
    /// Applies deployed-catalogue and `Succeeded`-state filtering ONLY to Foundry-backed roles
    /// (`chat`, `vision`, `voice`, `embedding`). Preserves server-provided options verbatim for
    /// `codex`, `image`, `copilot`, and other non-Foundry provider roles even when names overlap
    /// deployed or pending Foundry entries.
    public static func selectableCompatibleNames(
        forRole role: String,
        roleOptions: [String],
        deployments: [JarvisManagedDeployment],
        usableCatalogue: JarvisModelCatalogue?
    ) -> [String] {
        guard isFoundryBackedRole(role) else {
            return roleOptions
        }
        let managedByName = Dictionary(
            deployments.map { ($0.name, $0) },
            uniquingKeysWith: { _, latest in latest }
        )
        let withoutBlocked = roleOptions.filter { name in
            guard let managed = managedByName[name] else { return true }
            return managed.isSucceeded
        }
        guard let usableCatalogue, !usableCatalogue.deployments.isEmpty else {
            return withoutBlocked
        }
        let usableNames = Set(usableCatalogue.deployments.map(\.name))
        return withoutBlocked.filter { usableNames.contains($0) }
    }

    /// Intersects compatible Foundry model names with usable deployments from `/models` and
    /// `Succeeded` state from `/models/deployment-options`. Prefer `selectableCompatibleNames(forRole:...)`
    /// for role pickers so non-Foundry roles preserve all server-provided options.
    public static func selectableCompatibleNames(
        roleOptions: [String],
        deployments: [JarvisManagedDeployment],
        usableCatalogue: JarvisModelCatalogue?
    ) -> [String] {
        let managedByName = Dictionary(
            deployments.map { ($0.name, $0) },
            uniquingKeysWith: { _, latest in latest }
        )
        let withoutBlocked = roleOptions.filter { name in
            guard let managed = managedByName[name] else { return true }
            return managed.isSucceeded
        }
        guard let usableCatalogue, !usableCatalogue.deployments.isEmpty else {
            return withoutBlocked
        }
        let usableNames = Set(usableCatalogue.deployments.map(\.name))
        let hasCatalogueOverlap = withoutBlocked.contains { usableNames.contains($0) }
        return withoutBlocked.filter { name in
            if managedByName[name] != nil {
                return usableNames.contains(name)
            }
            return hasCatalogueOverlap ? usableNames.contains(name) : true
        }
    }

    /// True when `GET /models/deployment-options` is not live or temporarily unavailable so the UI
    /// should retain the legacy detailed flow only.
    public static func isOptionsRouteUnavailable(_ error: Error) -> Bool {
        guard let settingsError = error as? JarvisSettingsClientError else { return false }
        switch settingsError {
        case .notFound, .unavailable:
            return true
        case .httpStatus(let status):
            return status == 404 || status == 501 || status == 503
        case .serverError(let status, _, _):
            return status == 404 || status == 501 || status == 503
        default:
            return false
        }
    }

    /// True when a 409 error indicates an ambiguous model name that needs detailed version/SKU selection.
    public static func isAmbiguousError(_ error: Error) -> Bool {
        guard let settingsError = error as? JarvisSettingsClientError else { return false }
        guard case .serverError(let status, let message, let code) = settingsError, status == 409 else {
            return false
        }
        if let code, code.lowercased().contains("ambiguous") { return true }
        return message.lowercased().contains("ambiguous")
    }

    private static func matches(_ value: String, pattern: String) -> Bool {
        value.range(of: pattern, options: .regularExpression) != nil
    }
}

/// Coalesces overlapping Models refreshes so approval, foreground, manual, and verified `settings_changed`
/// triggers never spawn duplicate parallel reads and never drop a verified completion arriving mid-refresh.
public struct JarvisModelsRefreshCoalescer: Equatable, Sendable {
    public struct Request: Equatable, Sendable {
        public var bypassCaches: Bool
        public var verifiedCompletion: Bool

        public init(bypassCaches: Bool, verifiedCompletion: Bool = false) {
            self.bypassCaches = bypassCaches
            self.verifiedCompletion = verifiedCompletion
        }

        public mutating func merge(_ other: Request) {
            bypassCaches = bypassCaches || other.bypassCaches
            verifiedCompletion = verifiedCompletion || other.verifiedCompletion
        }
    }

    public private(set) var isRunning = false
    public private(set) var pending: Request?
    public private(set) var deferredWhileHidden = false

    public init() {}

    /// Enqueues a refresh request. Starts immediately if idle and visible; coalesces into one trailing pass
    /// if a pass is already in flight; defers verified/cache-bypassing updates while hidden so no network work
    /// runs until the Models screen is visible again.
    public mutating func enqueue(_ request: Request, isVisible: Bool) -> Request? {
        guard isVisible else {
            if request.verifiedCompletion || request.bypassCaches {
                deferredWhileHidden = true
            }
            return nil
        }
        if isRunning {
            if var existing = pending {
                existing.merge(request)
                pending = existing
            } else {
                pending = request
            }
            return nil
        }
        isRunning = true
        return request
    }

    /// Completes the active pass and returns the single coalesced trailing request if any arrived in flight.
    public mutating func completeCurrentPass(isVisible: Bool) -> Request? {
        guard isRunning else { return nil }
        guard let next = pending else {
            isRunning = false
            return nil
        }
        pending = nil
        guard isVisible else {
            if next.verifiedCompletion || next.bypassCaches {
                deferredWhileHidden = true
            }
            isRunning = false
            return nil
        }
        return next
    }

    /// Consumes a deferred update when Models becomes visible again and returns the bypass-cache request to run.
    public mutating func consumeDeferredOnAppear() -> Request? {
        guard deferredWhileHidden else { return nil }
        deferredWhileHidden = false
        return enqueue(Request(bypassCaches: true, verifiedCompletion: true), isVisible: true)
    }

    /// Cancels active execution when Models disappears, preserving any unfinished verified completion for re-entry.
    public mutating func cancelForDisappear(currentWasVerified: Bool) {
        if currentWasVerified || pending?.verifiedCompletion == true {
            deferredWhileHidden = true
        }
        isRunning = false
        pending = nil
    }
}

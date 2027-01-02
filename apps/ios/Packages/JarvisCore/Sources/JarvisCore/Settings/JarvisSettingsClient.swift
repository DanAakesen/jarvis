import Foundation

public indirect enum JarvisSettingsValue: Codable, Equatable, Sendable {
    case object([String: JarvisSettingsValue])
    case array([JarvisSettingsValue])
    case string(String)
    case integer(Int)
    case number(Double)
    case boolean(Bool)
    case null

    public init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        if value.decodeNil() {
            self = .null
        } else if let result = try? value.decode(Bool.self) {
            self = .boolean(result)
        } else if let result = try? value.decode(Int.self) {
            self = .integer(result)
        } else if let result = try? value.decode(Double.self) {
            self = .number(result)
        } else if let result = try? value.decode(String.self) {
            self = .string(result)
        } else if let result = try? decoder.container(keyedBy: DynamicCodingKey.self) {
            var object: [String: JarvisSettingsValue] = [:]
            for key in result.allKeys {
                object[key.stringValue] = try result.decode(JarvisSettingsValue.self, forKey: key)
            }
            self = .object(object)
        } else if var result = try? decoder.unkeyedContainer() {
            var array: [JarvisSettingsValue] = []
            while !result.isAtEnd {
                array.append(try result.decode(JarvisSettingsValue.self))
            }
            self = .array(array)
        } else {
            throw DecodingError.dataCorruptedError(in: value, debugDescription: "Unsupported JSON value")
        }
    }

    public func encode(to encoder: Encoder) throws {
        switch self {
        case .object(let values):
            var container = encoder.container(keyedBy: DynamicCodingKey.self)
            for (key, value) in values {
                try container.encode(value, forKey: DynamicCodingKey(stringValue: key)!)
            }
        case .array(let values):
            var container = encoder.unkeyedContainer()
            for value in values { try container.encode(value) }
        case .string(let value):
            var container = encoder.singleValueContainer()
            try container.encode(value)
        case .integer(let value):
            var container = encoder.singleValueContainer()
            try container.encode(value)
        case .number(let value):
            var container = encoder.singleValueContainer()
            try container.encode(value)
        case .boolean(let value):
            var container = encoder.singleValueContainer()
            try container.encode(value)
        case .null:
            var container = encoder.singleValueContainer()
            try container.encodeNil()
        }
    }

    public subscript(_ key: String) -> JarvisSettingsValue? {
        guard case .object(let values) = self else { return nil }
        return values[key]
    }

    public var objectValues: [String: JarvisSettingsValue] {
        guard case .object(let values) = self else { return [:] }
        return values
    }

    public var arrayValues: [String] {
        guard case .array(let values) = self else { return [] }
        return values.compactMap(\.stringValue)
    }

    public var stringValue: String? {
        guard case .string(let value) = self else { return nil }
        return value
    }

    public var booleanValue: Bool? {
        guard case .boolean(let value) = self else { return nil }
        return value
    }

    public var integerValue: Int? {
        switch self {
        case .integer(let value): value
        case .number(let value) where value.isFinite && value.rounded() == value: Int(exactly: value)
        default: nil
        }
    }

    public var numberValue: Double? {
        switch self {
        case .integer(let value): Double(value)
        case .number(let value) where value.isFinite: value
        default: nil
        }
    }
}

private struct DynamicCodingKey: CodingKey, Hashable {
    let stringValue: String
    let intValue: Int?

    init?(stringValue: String) {
        self.stringValue = stringValue
        intValue = nil
    }

    init?(intValue: Int) {
        stringValue = String(intValue)
        self.intValue = intValue
    }
}

public struct JarvisRuntimeRoleAssignment: Equatable, Sendable {
    public let configuredDeployment: String?
    public let activeDeployment: String?
    public let deployed: Bool
    public let compatibleDeployments: [String]
    public let readOnly: Bool

    public init(
        configuredDeployment: String?,
        activeDeployment: String?,
        deployed: Bool,
        compatibleDeployments: [String],
        readOnly: Bool
    ) {
        self.configuredDeployment = configuredDeployment
        self.activeDeployment = activeDeployment
        self.deployed = deployed
        self.compatibleDeployments = compatibleDeployments
        self.readOnly = readOnly
    }

    init?(value: JarvisSettingsValue) {
        guard case .object = value else { return nil }
        let configured = value["configuredDeployment"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
        let active = value["activeDeployment"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
        configuredDeployment = (configured?.isEmpty == false) ? configured : nil
        activeDeployment = (active?.isEmpty == false) ? active : nil
        deployed = value["deployed"]?.booleanValue ?? false
        compatibleDeployments = value["compatibleDeployments"]?.arrayValues ?? []
        readOnly = value["readOnly"]?.booleanValue ?? false
    }
}

public struct JarvisSettingsResponse: Codable, Equatable, Sendable {
    public let settings: JarvisSettingsValue
    public let options: JarvisSettingsValue
    public let credentials: [JarvisCredential]
    /// Marker the server adds only when ranked X watches were requested and returned.
    public let watchPriorities: Int?

    public init(settings: JarvisSettingsValue, options: JarvisSettingsValue, credentials: [JarvisCredential],
                watchPriorities: Int? = nil) {
        self.settings = settings
        self.options = options
        self.credentials = credentials
        self.watchPriorities = watchPriorities
    }

    public func value(area: String, key: String) -> JarvisSettingsValue? {
        settings[area]?[key]
    }

    public func string(area: String, key: String) -> String? {
        value(area: area, key: key)?.stringValue
    }

    public func boolean(area: String, key: String) -> Bool? {
        value(area: area, key: key)?.booleanValue
    }

    public func runtimeRole(_ role: String) -> JarvisRuntimeRoleAssignment? {
        options["runtimeRoles"]?[role].flatMap(JarvisRuntimeRoleAssignment.init(value:))
    }

    public var visibleRoleNames: [String] {
        var names = Set((settings["roles"]?.objectValues ?? [:]).keys)
        names.formUnion((options["runtimeRoles"]?.objectValues ?? [:]).keys)
        names.remove("research")
        return names.sorted()
    }

    public func isRoleReadOnly(_ role: String) -> Bool {
        if role == "transcription" { return true }
        if options["roles"]?[role]?["readOnly"]?.booleanValue == true { return true }
        if settings["roles"]?[role] == nil { return true }
        return false
    }
}

public struct JarvisCredential: Codable, Equatable, Sendable, Identifiable {
    public let name: String
    public let status: String
    public let expiresAt: String?
    public let lastRenewedAt: String?

    public var id: String { name }
}

public struct JarvisSettingsPatch: Codable, Equatable, Sendable {
    public let areas: [String: [String: JarvisSettingsValue]]

    public init(area: String, key: String, value: JarvisSettingsValue) {
        areas = [area: [key: value]]
    }

    public init(role: String, values: [String: JarvisSettingsValue]) {
        areas = ["roles": [role: .object(values)]]
    }

    public init(areas: [String: [String: JarvisSettingsValue]]) {
        self.areas = areas
    }

    private enum CodingKeys: String, CodingKey {
        case areas = "settings"
    }
}

public struct JarvisModelCatalogue: Codable, Equatable, Sendable {
    public let source: String
    public let deployments: [JarvisModelDeployment]
    public let reason: String?
}

public struct JarvisModelDeployment: Codable, Equatable, Sendable, Identifiable {
    public let name: String
    public let model: String
    public let version: String
    public let sku: String
    public let capacity: Int
    public let capabilities: [String]
    public let reasoningEfforts: [String]

    public var id: String { name }
}

public struct JarvisDeploymentRequest: Codable, Equatable, Sendable {
    public let status: String
    public let name: String

    public var isPendingApproval: Bool {
        status == "running" || status == "approval_pending"
    }

    public init(status: String, name: String) {
        self.status = status
        self.name = name
    }
}

public struct JarvisTargetBound: Codable, Equatable, Sendable {
    public let label: String
    public let unit: String
    public let min: Int
    public let max: Int
}

public struct JarvisTargetValues: Codable, Equatable, Sendable {
    public let targets: [String: JarvisSettingsValue]
    public let bounds: [String: JarvisTargetBound]
    public let missing: [String]
    public let updatedAt: String?
}

public struct JarvisHealthUploadCredential: Codable, Equatable, Sendable {
    public let state: String
    public let expiresAt: String?
}

public struct JarvisMemoryItem: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let kind: String
    public let title: String
    public let folder: String
    public let text: String
    public let updatedAt: String?

    public init(id: String, kind: String, title: String, folder: String, text: String, updatedAt: String?) {
        self.id = id
        self.kind = kind
        self.title = title
        self.folder = folder
        self.text = text
        self.updatedAt = updatedAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: DynamicCodingKey.self)
        let rawID = try container.decode(JarvisSettingsValue.self, forKey: DynamicCodingKey(stringValue: "id")!)
        switch rawID {
        case .string(let value): id = value
        case .integer(let value): id = String(value)
        default:
            throw DecodingError.dataCorruptedError(
                forKey: DynamicCodingKey(stringValue: "id")!,
                in: container,
                debugDescription: "Invalid memory identifier"
            )
        }
        let type = try container.decodeIfPresent(String.self, forKey: DynamicCodingKey(stringValue: "type")!) ?? "memory"
        kind = type
        let content = try container.decodeIfPresent(String.self, forKey: DynamicCodingKey(stringValue: "content")!)
            ?? container.decodeIfPresent(String.self, forKey: DynamicCodingKey(stringValue: "snippet")!)
            ?? ""
        text = String(content.prefix(20_000))
        folder = String((try container.decodeIfPresent(String.self, forKey: DynamicCodingKey(stringValue: "folder")!) ?? "General").prefix(40))
        let fallbackTitle = try container.decodeIfPresent(String.self, forKey: DynamicCodingKey(stringValue: "key")!)
            ?? container.decodeIfPresent(String.self, forKey: DynamicCodingKey(stringValue: "path")!)
            ?? String(text.prefix(80))
        title = String((try container.decodeIfPresent(String.self, forKey: DynamicCodingKey(stringValue: "title")!) ?? fallbackTitle).prefix(200))
        updatedAt = try container.decodeIfPresent(String.self, forKey: DynamicCodingKey(stringValue: "updatedAt")!)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: DynamicCodingKey.self)
        try container.encode(id, forKey: DynamicCodingKey(stringValue: "id")!)
        try container.encode(kind, forKey: DynamicCodingKey(stringValue: "type")!)
        try container.encode(title, forKey: DynamicCodingKey(stringValue: "title")!)
        try container.encode(folder, forKey: DynamicCodingKey(stringValue: "folder")!)
        try container.encode(text, forKey: DynamicCodingKey(stringValue: "content")!)
        try container.encodeIfPresent(updatedAt, forKey: DynamicCodingKey(stringValue: "updatedAt")!)
    }
}

public struct JarvisMemoryPage: Codable, Equatable, Sendable {
    public let items: [JarvisMemoryItem]
    public let count: Int
    public let limit: Int
    public let offset: Int
    public let hasMore: Bool
    public let rawCount: Int
    public let nextOffset: Int

    public init(
        items: [JarvisMemoryItem],
        count: Int,
        limit: Int,
        offset: Int,
        hasMore: Bool,
        rawCount: Int? = nil,
        nextOffset: Int? = nil
    ) {
        let rawCount = rawCount ?? count
        self.items = items
        self.count = count
        self.limit = limit
        self.offset = offset
        self.hasMore = hasMore
        self.rawCount = rawCount
        self.nextOffset = nextOffset ?? offset + rawCount
    }

    private enum CodingKeys: String, CodingKey {
        case items, count, limit, offset, hasMore, rawCount, nextOffset
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let count = try container.decode(Int.self, forKey: .count)
        let offset = try container.decode(Int.self, forKey: .offset)
        let rawCount = try container.decodeIfPresent(Int.self, forKey: .rawCount) ?? count
        items = try container.decode([JarvisMemoryItem].self, forKey: .items)
        self.count = count
        limit = try container.decode(Int.self, forKey: .limit)
        self.offset = offset
        hasMore = try container.decode(Bool.self, forKey: .hasMore)
        self.rawCount = rawCount
        nextOffset = try container.decodeIfPresent(Int.self, forKey: .nextOffset) ?? offset + rawCount
    }
}

public struct JarvisOwnerProfile: Codable, Equatable, Sendable {
    public let name: String
}

public struct JarvisProfileHistoryEntry: Decodable, Equatable, Sendable, Identifiable {
    public let field: String
    public let revision: Int
    public let content: String
    public let changedBy: String
    public let sourceMessageId: String?
    public let sourceMessageIds: [String]?
    public let changedAt: String
    public var id: String { "\(field)-\(revision)" }
}

public enum JarvisSettingsClientError: Error, Equatable, Sendable {
    case signInRequired
    case notOwner
    case unavailable
    case offline
    case timedOut
    case emptyResponse
    case webPageResponse
    case notFound
    case conflict
    case invalidRequest
    case invalidResponse
    case httpStatus(Int)
    case serverError(status: Int, message: String, code: String?)
}

public extension JarvisSettingsClientError {
    /// The server, or the client's own check, refused the change itself: sending it again cannot succeed. Network
    /// failures, time-outs, an unavailable service and 5xx answers are not refusals and are retried.
    var isRefusal: Bool {
        switch self {
        case .invalidRequest, .notFound, .conflict: true
        case .httpStatus(let status): (400..<500).contains(status)
        case .serverError(let status, _, _): (400..<500).contains(status)
        default: false
        }
    }

    var serverMessage: String? {
        if case .serverError(_, let message, _) = self, !message.isEmpty {
            return message
        }
        return nil
    }
}

public struct JarvisSettingsClient: Sendable {
    private let client: JarvisClient

    public init(client: JarvisClient) {
        self.client = client
    }

    public func loadSettings() async throws -> JarvisSettingsResponse {
        try await send(.get, path: ["settings"], idempotent: true)
    }

    /// Settings with X watch priorities (`GET /settings?watchPriorities=1`); an older server answers without them.
    public func loadRankedXWatchSettings() async throws -> JarvisSettingsResponse {
        try await send(.get, path: ["settings"], queryItems: [URLQueryItem(name: "watchPriorities", value: "1")], idempotent: true)
    }

    /// Dedicated owner PI model & reasoning configuration (`GET /settings/pi`).
    public func loadPiSettings() async throws -> JarvisPiSettingsResponse {
        let response: JarvisPiSettingsResponse = try await sendWithStructuredErrors(
            .get,
            path: ["settings", "pi"],
            idempotent: true,
            additionalSuccessStatuses: [400, 404, 405, 409, 422, 501]
        )
        try JarvisPiSettingsLogic.validateResponse(response)
        return response
    }

    /// Dedicated owner PI model & reasoning update (`PATCH /settings/pi`). Never auto-retried (`idempotent: false`).
    public func savePiSettings(_ patch: JarvisPiSettingsPatch) async throws -> JarvisPiSettingsResponse {
        try JarvisPiSettingsLogic.validatePatch(patch)
        let body = try JSONEncoder().encode(patch)
        let response: JarvisPiSettingsResponse = try await sendWithStructuredErrors(
            .patch,
            path: ["settings", "pi"],
            body: body,
            idempotent: false,
            additionalSuccessStatuses: [400, 404, 405, 409, 422, 501, 503]
        )
        try JarvisPiSettingsLogic.validateResponse(response)
        return response
    }

    /// PI's own model on its direct route (`GET /settings/pi/background`). `.notFound` while the server has none.
    public func loadPiBackgroundSettings() async throws -> JarvisPiSettingsResponse {
        try JarvisPiSettingsLogic.backgroundSelection(await loadPiBackgroundResponse())
    }

    func loadPiBackgroundResponse() async throws -> JarvisPiBackgroundSettingsResponse {
        try await sendWithStructuredErrors(
            .get,
            path: ["settings", "pi", "background"],
            idempotent: true,
            additionalSuccessStatuses: [400, 404, 405, 409, 422, 501]
        )
    }

    /// `PATCH /settings/pi/background`. Never auto-retried (`idempotent: false`).
    public func savePiBackgroundSettings(_ patch: JarvisPiSettingsPatch) async throws -> JarvisPiSettingsResponse {
        try JarvisPiSettingsLogic.validatePatch(patch)
        let body = try JSONEncoder().encode(patch)
        let response: JarvisPiBackgroundSettingsResponse = try await sendWithStructuredErrors(
            .patch,
            path: ["settings", "pi", "background"],
            body: body,
            idempotent: false,
            additionalSuccessStatuses: [400, 404, 405, 409, 422, 501, 503]
        )
        return try JarvisPiSettingsLogic.backgroundSelection(response)
    }

    public func loadProfileHistory() async throws -> [JarvisProfileHistoryEntry] {
        struct Response: Decodable { let entries: [JarvisProfileHistoryEntry] }
        let response: Response = try await send(.get, path: ["settings", "profile-history"], idempotent: true)
        return response.entries
    }

    /// Conditional read for the repository layer.
    public func fetchSettings(validator: String?) async throws -> JarvisFetchResult<JarvisSettingsResponse> {
        do {
            return try await client.conditionalGet(path: ["settings"], validator: validator) {
                guard let value = try? JSONDecoder().decode(JarvisSettingsResponse.self, from: $0.body) else {
                    throw JarvisSettingsClientError.invalidResponse
                }
                return value
            }
        } catch {
            throw Self.map(error)
        }
    }

    public func fetchAppearance(validator: String?) async throws -> JarvisFetchResult<JarvisAppearanceConfiguration> {
        do {
            return try await client.conditionalGet(path: ["settings", "appearance"], validator: validator) {
                guard let value = try? JSONDecoder().decode(JarvisAppearanceConfiguration.self, from: $0.body) else {
                    throw JarvisSettingsClientError.invalidResponse
                }
                return value
            }
        } catch let error as JarvisSettingsClientError { throw error }
          catch { throw Self.map(error) }
    }

    /// The server initializes each legacy field only if no device has saved it yet.
    public func initializeAppearance(_ values: [String: JarvisSettingsValue]) async throws -> JarvisSettingsResponse {
        let keys: Set<String> = ["opening-screen", "background-motion"]
        guard !values.isEmpty, Set(values.keys).isSubset(of: keys) else {
            throw JarvisSettingsClientError.invalidRequest
        }
        try JarvisSettingsLogic.validateSettingsPatch(.init(areas: ["appearance": values]))
        let body = try JSONEncoder().encode(["initializeAppearance": values])
        return try await send(.patch, path: ["settings"], body: body)
    }

    public func saveSettings(
        _ patch: JarvisSettingsPatch,
        appearanceRegistry: JarvisSettingsValue? = nil
    ) async throws -> JarvisSettingsResponse {
        try JarvisSettingsLogic.validateSettingsPatch(patch, appearanceRegistry: appearanceRegistry)
        let body = try JSONEncoder().encode(patch)
        return try await send(.patch, path: ["settings"], body: body)
    }

    /// Stores a picture for the backdrop. It is private and not chosen yet: the returned revision is saved as
    /// `backdrop-image` with the choice, so a failed upload or save never changes the saved backdrop. Throws
    /// `JarvisBackdropError.refused` with the server's own sentence when it does not take the picture.
    public func uploadBackdropPicture(_ data: Data) async throws -> JarvisBackdropUpload {
        guard !data.isEmpty, let type = JarvisBackdropRules.imageType(of: data) else {
            throw JarvisBackdropError.refused(JarvisBackdropRules.notAPicture)
        }
        guard data.count <= JarvisBackdropRules.uploadLimit else {
            throw JarvisBackdropError.refused(JarvisBackdropRules.tooLarge)
        }
        let boundary = "jarvis-" + UUID().uuidString
        let body = JarvisNoteAttachmentRules.multipart(
            data, filename: "backdrop." + type.fileExtension, mimeType: type.mimeType, boundary: boundary
        )
        let response: HTTPResponse
        do {
            response = try await client.performAuthenticatedRequest(
                method: .post, path: ["settings", "appearance", "backdrop"], body: body,
                contentType: "multipart/form-data; boundary=\(boundary)", idempotent: false,
                additionalSuccessStatuses: [400, 413, 415], timeout: .seconds(60), limitToConfiguredTimeout: false
            )
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw Self.map(error)
        }
        guard response.statusCode == 201 else {
            struct Reason: Decodable { let error: String }
            if let reason = try? JSONDecoder().decode(Reason.self, from: response.body), !reason.error.isEmpty {
                throw JarvisBackdropError.refused(reason.error)
            }
            throw JarvisSettingsClientError.httpStatus(response.statusCode)
        }
        guard let upload = try? JSONDecoder().decode(JarvisBackdropUpload.self, from: response.body),
              JarvisBackdropRules.isRevision(upload.revision) else {
            throw JarvisSettingsClientError.invalidResponse
        }
        return upload
    }

    /// The stored picture of a backdrop revision: a JPEG, never larger than the server's limit.
    public func loadBackdropPicture(revision: String) async throws -> Data {
        guard JarvisBackdropRules.isRevision(revision) else { throw JarvisSettingsClientError.invalidRequest }
        let response: HTTPResponse
        do {
            response = try await client.performAuthenticatedRequest(
                method: .get, path: ["settings", "appearance", "backdrop", revision], contentType: nil, idempotent: true,
                accept: "image/jpeg", timeout: .seconds(60), limitToConfiguredTimeout: false
            )
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw Self.map(error)
        }
        guard JarvisBackdropRules.imageType(of: response.body) == .jpeg,
              response.body.count <= JarvisBackdropRules.storedLimit else {
            throw JarvisSettingsClientError.invalidResponse
        }
        return response.body
    }

    public func loadModels() async throws -> JarvisModelCatalogue {
        try await send(.get, path: ["models"], idempotent: true)
    }

    /// Owner deployment discovery (`GET /models/deployment-options`) with optional exact filtered lookup.
    public func loadDeploymentOptions(
        model: String? = nil,
        version: String? = nil
    ) async throws -> JarvisDeploymentOptionsResponse {
        var queryItems: [URLQueryItem] = []
        if let model {
            let trimmed = model.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                guard JarvisDeploymentOptionsLogic.validModelName(trimmed) else {
                    throw JarvisSettingsClientError.invalidRequest
                }
                queryItems.append(URLQueryItem(name: "model", value: trimmed))
            }
        }
        if let version {
            let trimmed = version.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                guard JarvisDeploymentOptionsLogic.validVersion(trimmed) else {
                    throw JarvisSettingsClientError.invalidRequest
                }
                queryItems.append(URLQueryItem(name: "version", value: trimmed))
            }
        }
        let response: JarvisDeploymentOptionsResponse = try await sendWithStructuredErrors(
            .get,
            path: ["models", "deployment-options"],
            queryItems: queryItems,
            idempotent: true
        )
        guard response.schemaVersion == JarvisDeploymentOptionsResponse.supportedSchemaVersion else {
            throw JarvisSettingsClientError.serverError(
                status: 422,
                message: "Unsupported deployment options schema version.",
                code: "unsupported_schema"
            )
        }
        return response
    }

    public func loadXWatchUsage() async throws -> JarvisXWatchUsage {
        try await send(.get, path: ["settings", "x-usage"], idempotent: true)
    }

    /// `ranked` saves with priorities (`?watchPriorities=1`); every watch and the expected snapshot then carry one.
    public func saveXWatches(_ watches: [JarvisXWatch], expected: [JarvisXWatch], ranked: Bool = false) async throws -> JarvisSettingsResponse {
        struct WatchPatch: Encodable {
            let settings: [String: JarvisXWatchlist]
            let expectedXWatches: [JarvisXWatch]
        }
        if ranked, (watches + expected).contains(where: { $0.priority == nil }) { throw JarvisSettingsClientError.invalidRequest }
        let patch = WatchPatch(settings: ["xWatchlist": .init(watches: watches)], expectedXWatches: expected)
        let fresh: JarvisSettingsResponse = try await send(
            .patch, path: ["settings"],
            queryItems: ranked ? [URLQueryItem(name: "watchPriorities", value: "1")] : [],
            body: JSONEncoder().encode(patch))
        _ = try fresh.xWatchlist()
        return fresh
    }

    /// Quick Foundry model provisioning request (`POST /models/deployments` with `{ "model": ... }`).
    /// Never auto-retried; requires Activity approval (202 `{ status: "running", name }`).
    public func requestDeployment(model: String) async throws -> JarvisDeploymentRequest {
        let trimmed = model.trimmingCharacters(in: .whitespacesAndNewlines)
        guard JarvisDeploymentOptionsLogic.validModelName(trimmed) else {
            throw JarvisSettingsClientError.invalidRequest
        }
        let body = try JSONEncoder().encode(QuickDeploymentBody(model: trimmed))
        return try await sendWithStructuredErrors(.post, path: ["models", "deployments"], body: body, idempotent: false)
    }

    /// Detailed Foundry model provisioning request (`POST /models/deployments` with explicit version, SKU, capacity,
    /// and optional upgrade/content filter settings). Never auto-retried; requires Activity approval.
    public func requestDeployment(_ request: JarvisDeploymentDetailedRequest) async throws -> JarvisDeploymentRequest {
        guard JarvisDeploymentOptionsLogic.validDetailedRequest(request) else {
            throw JarvisSettingsClientError.invalidRequest
        }
        let body = try JSONEncoder().encode(request)
        return try await sendWithStructuredErrors(.post, path: ["models", "deployments"], body: body, idempotent: false)
    }

    public func requestDeployment(model: String, version: String, sku: String, capacity: Int) async throws -> JarvisDeploymentRequest {
        try await requestDeployment(
            JarvisDeploymentDetailedRequest(model: model, version: version, sku: sku, capacity: capacity)
        )
    }

    /// Requests a deployment update (`PATCH /models/deployments/:name`) with a validated nonempty subset
    /// of that deployment's advertised `editableFields`. Never auto-retried; requires Activity approval.
    public func updateDeployment(
        named name: String,
        patch: JarvisDeploymentPatch,
        editableFields: [String]
    ) async throws -> JarvisDeploymentRequest {
        let allowed = Set(editableFields.compactMap(JarvisDeploymentEditableField.init(rawValue:)))
        return try await updateDeployment(named: name, patch: patch, editableFields: allowed)
    }

    /// Requests a deployment update (`PATCH /models/deployments/:name`) with a validated nonempty subset
    /// of that deployment's advertised `editableFields`. Never auto-retried; requires Activity approval.
    public func updateDeployment(
        named name: String,
        patch: JarvisDeploymentPatch,
        editableFields: Set<JarvisDeploymentEditableField>
    ) async throws -> JarvisDeploymentRequest {
        guard JarvisSettingsLogic.validDeploymentName(name) else { throw JarvisSettingsClientError.invalidRequest }
        let payload = try patch.validatedPayload(allowing: editableFields)
        let body = try JSONEncoder().encode(payload)
        return try await sendWithStructuredErrors(
            .patch,
            path: ["models", "deployments", name],
            body: body,
            idempotent: false
        )
    }

    public func removeDeployment(named name: String) async throws -> JarvisDeploymentRequest {
        guard JarvisSettingsLogic.validDeploymentName(name) else { throw JarvisSettingsClientError.invalidRequest }
        return try await sendWithStructuredErrors(.delete, path: ["models", "deployments", name], idempotent: false)
    }

    public func renewCredential(named name: String) async throws -> JarvisCredential {
        guard JarvisSettingsLogic.validCredentialName(name) else { throw JarvisSettingsClientError.invalidRequest }
        let response: CredentialResponse = try await send(.post, path: ["settings", "credentials", name, "renew"])
        return response.credential
    }

    /// The shared sleep goal Home and Health read. `.notFound` means a server that does not share one yet.
    public func loadSleepTarget() async throws -> JarvisSleepTarget {
        try await mappingHealthErrors { try await JarvisHealthClient(client: client).sleepTarget() }
    }

    @discardableResult
    public func saveSleepTarget(_ hours: Double) async throws -> JarvisSleepTarget {
        do {
            return try await mappingHealthErrors { try await JarvisHealthClient(client: client).saveSleepTarget(hours) }
        } catch JarvisSettingsClientError.unavailable {
            // A 503 can follow a write that went through, so read the goal before anyone writes it again.
            let current = try await loadSleepTarget()
            guard current.targets.sleepHours == hours else { throw JarvisSettingsClientError.unavailable }
            return current
        }
    }

    private func mappingHealthErrors<Value>(_ work: () async throws -> Value) async throws -> Value {
        do {
            return try await work()
        } catch is CancellationError {
            throw CancellationError()
        } catch let error as URLError where error.code == .cancelled {
            throw CancellationError()
        } catch is JarvisHealthClientError {
            throw JarvisSettingsClientError.invalidResponse
        } catch {
            throw Self.map(error)
        }
    }

    public func loadTrainingTargets() async throws -> JarvisTargetValues {
        let value: JarvisTargetValues = try await send(.get, path: ["health", "training-targets"], idempotent: true)
        try Self.validateTargets(value, keys: ["gymSessionsPerWeek", "runSessionsPerWeek", "dailySteps"])
        return value
    }

    public func saveTrainingTargets(
        _ changes: [String: Int?],
        bounds: [String: JarvisTargetBound]
    ) async throws -> JarvisTargetValues {
        try JarvisSettingsLogic.validateTargets(
            changes,
            keys: ["gymSessionsPerWeek", "runSessionsPerWeek", "dailySteps"],
            bounds: bounds
        )
        let body = try JSONEncoder().encode(TargetPatch(values: changes))
        let value: JarvisTargetValues = try await send(.patch, path: ["health", "training-targets"], body: body)
        try Self.validateTargets(value, keys: ["gymSessionsPerWeek", "runSessionsPerWeek", "dailySteps"])
        return value
    }

    public func loadNutritionTargets() async throws -> JarvisTargetValues {
        let value: JarvisTargetValues = try await send(.get, path: ["health", "nutrition-targets"], idempotent: true)
        try Self.validateTargets(value, keys: ["restingKcal", "deficitKcal", "proteinGrams"])
        return value
    }

    public func saveNutritionTargets(
        _ changes: [String: Int?],
        bounds: [String: JarvisTargetBound]
    ) async throws -> JarvisTargetValues {
        try JarvisSettingsLogic.validateTargets(
            changes,
            keys: ["restingKcal", "deficitKcal", "proteinGrams"],
            bounds: bounds
        )
        let body = try JSONEncoder().encode(TargetPatch(values: changes))
        let value: JarvisTargetValues = try await send(.patch, path: ["health", "nutrition-targets"], body: body)
        try Self.validateTargets(value, keys: ["restingKcal", "deficitKcal", "proteinGrams"])
        return value
    }

    public func loadHealthUploadCredential() async throws -> JarvisHealthUploadCredential {
        try await send(.get, path: ["health", "upload-credential"], idempotent: true)
    }

    public func loadMemory(query: String = "", offset: Int = 0, limit: Int = JarvisSettingsLogic.memoryPageSize) async throws -> JarvisMemoryPage {
        guard JarvisSettingsLogic.validMemoryPage(offset: offset, limit: limit),
              query.utf8.count <= JarvisSettingsLogic.maximumMemoryQueryBytes else {
            throw JarvisSettingsClientError.invalidRequest
        }
        var items = [
            URLQueryItem(name: "folder", value: "General"),
            URLQueryItem(name: "limit", value: String(limit)),
            URLQueryItem(name: "offset", value: String(offset)),
        ]
        if !query.isEmpty { items.append(URLQueryItem(name: "query", value: query)) }
        let page: JarvisMemoryPage = try await send(
            .get, path: ["memory"], queryItems: items, idempotent: true
        )
        let visibleItems = page.items.filter { $0.kind == "memory" }
        guard page.count == page.items.count, page.items.count <= limit,
              page.limit == limit, page.offset == offset,
              page.rawCount == page.count, page.nextOffset == offset + page.rawCount,
              (!page.hasMore || page.nextOffset > offset),
              visibleItems.allSatisfy({
                  JarvisSettingsLogic.validMemoryID($0.id) && $0.text.utf8.count <= 20_000
              }) else {
            throw JarvisSettingsClientError.invalidResponse
        }
        return JarvisMemoryPage(
            items: visibleItems,
            count: visibleItems.count,
            limit: page.limit,
            offset: page.offset,
            hasMore: page.hasMore,
            rawCount: page.rawCount,
            nextOffset: page.nextOffset
        )
    }

    public func readMemory(id: String) async throws -> JarvisMemoryItem {
        guard JarvisSettingsLogic.validMemoryID(id) else { throw JarvisSettingsClientError.invalidRequest }
        return try await send(.get, path: ["memory", id], idempotent: true)
    }

    public func updateMemory(id: String, text: String) async throws {
        guard JarvisSettingsLogic.validMemoryID(id),
              JarvisSettingsLogic.validMemoryText(text) else {
            throw JarvisSettingsClientError.invalidRequest
        }
        let body = try JSONEncoder().encode(MemoryPatch(text: text))
        try await sendNoContent(.patch, path: ["memory", id], body: body)
    }

    public func deleteMemory(id: String) async throws -> Bool {
        guard JarvisSettingsLogic.validMemoryID(id) else { throw JarvisSettingsClientError.invalidRequest }
        let response = try await perform(.delete, path: ["memory", id], idempotent: false)
        return response.statusCode == 202
    }

    public func loadOwnerProfile() async throws -> JarvisOwnerProfile {
        try await send(.get, path: ["me"], idempotent: true)
    }

    /// Signs this device out. `leaving` runs first, while the session still authorises what the server must be told;
    /// its requests and the revoke are sent only as the session being signed out. False when a newer sign-in replaced
    /// it: the phone stays signed in.
    @discardableResult
    public func signOut(leaving: @escaping @Sendable () async -> Void = {}) async throws -> Bool {
        try await endSession(after: leaving) { try await $0.revokeCurrentSession() }
    }

    /// As `signOut(leaving:)`, for every device.
    @discardableResult
    public func signOutAllDevices(leaving: @escaping @Sendable () async -> Void = {}) async throws -> Bool {
        try await endSession(after: leaving) { try await !$0.revokeAllSessions().keptNewerSignIn }
    }

    private func endSession(
        after leaving: @escaping @Sendable () async -> Void,
        revoke: @Sendable (JarvisClient) async throws -> Bool
    ) async throws -> Bool {
        do {
            return try await client.forCurrentSignIn {
                await leaving()
                return try await revoke(client)
            } ?? false
        } catch {
            throw Self.map(error)
        }
    }

    private func send<Response: Decodable>(
        _ method: HTTPMethod,
        path: [String],
        queryItems: [URLQueryItem] = [],
        body: Data? = nil,
        idempotent: Bool = false
    ) async throws -> Response {
        let response = try await perform(
            method, path: path, queryItems: queryItems, body: body, idempotent: idempotent
        )
        do {
            return try JSONDecoder().decode(Response.self, from: response.body)
        } catch {
            if response.body.isEmpty { throw JarvisSettingsClientError.emptyResponse }
            if response.header("Content-Type")?.lowercased().hasPrefix("text/html") == true {
                throw JarvisSettingsClientError.webPageResponse
            }
            throw JarvisSettingsClientError.invalidResponse
        }
    }

    private func sendWithStructuredErrors<Response: Decodable>(
        _ method: HTTPMethod,
        path: [String],
        queryItems: [URLQueryItem] = [],
        body: Data? = nil,
        idempotent: Bool,
        additionalSuccessStatuses: Set<Int> = [202, 204, 400, 404, 409, 422, 503]
    ) async throws -> Response {
        let response: HTTPResponse
        do {
            response = try await client.performAuthenticatedRequest(
                method: method,
                path: path,
                queryItems: queryItems,
                body: body,
                idempotent: idempotent,
                additionalSuccessStatuses: additionalSuccessStatuses
            )
        } catch is CancellationError {
            throw CancellationError()
        } catch let error as URLError where error.code == .cancelled {
            throw CancellationError()
        } catch {
            throw Self.map(error)
        }
        if !(200..<300).contains(response.statusCode) {
            throw Self.mapStructuredError(response)
        }
        do {
            return try JSONDecoder().decode(Response.self, from: response.body)
        } catch {
            if response.body.isEmpty { throw JarvisSettingsClientError.emptyResponse }
            if response.header("Content-Type")?.lowercased().hasPrefix("text/html") == true {
                throw JarvisSettingsClientError.webPageResponse
            }
            throw JarvisSettingsClientError.invalidResponse
        }
    }

    private static func mapStructuredError(_ response: HTTPResponse) -> JarvisSettingsClientError {
        if let payload = try? JSONDecoder().decode(ServerErrorBody.self, from: response.body) {
            let trimmed = payload.error.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                return .serverError(status: response.statusCode, message: trimmed, code: payload.code)
            }
        }
        switch response.statusCode {
        case 400: return .invalidRequest
        case 404: return .notFound
        case 409: return .conflict
        case 503: return .unavailable
        default: return .httpStatus(response.statusCode)
        }
    }

    private func sendNoContent(
        _ method: HTTPMethod,
        path: [String],
        body: Data? = nil
    ) async throws {
        _ = try await perform(method, path: path, body: body, idempotent: false)
    }

    private func perform(
        _ method: HTTPMethod,
        path: [String],
        queryItems: [URLQueryItem] = [],
        body: Data? = nil,
        idempotent: Bool
    ) async throws -> HTTPResponse {
        do {
            return try await client.performAuthenticatedRequest(
                method: method,
                path: path,
                queryItems: queryItems,
                body: body,
                idempotent: idempotent,
                additionalSuccessStatuses: [202, 204]
            )
        } catch is CancellationError {
            throw CancellationError()
        } catch let error as URLError where error.code == .cancelled {
            throw CancellationError()
        } catch {
            throw Self.map(error)
        }
    }

    private static func map(_ error: Error) -> JarvisSettingsClientError {
        guard let error = error as? JarvisClientError else { return .offline }
        switch error {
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

    private static func validateTargets(_ value: JarvisTargetValues, keys: Set<String>) throws {
        guard Set(value.targets.keys) == keys,
              Set(value.bounds.keys) == keys,
              value.bounds.values.allSatisfy({
                  !$0.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
                      $0.label.count <= 80 && !$0.unit.isEmpty && $0.unit.count <= 16 &&
                      $0.min >= 0 && $0.max >= $0.min
              }),
              value.targets.allSatisfy({ key, target in
                  guard let bound = value.bounds[key] else { return false }
                  switch target {
                  case .null: return JarvisSettingsLogic.validTarget(nil, bound: bound)
                  case .integer(let integer): return JarvisSettingsLogic.validTarget(integer, bound: bound)
                  default: return false
                  }
              }),
              Set(value.missing) == Set(keys.filter({
                  if case .null = value.targets[$0] { return true }
                  return false
              })),
              value.updatedAt.map(validISO8601Date) ?? true else {
            throw JarvisSettingsClientError.invalidResponse
        }
    }
}

private struct QuickDeploymentBody: Encodable {
    let model: String
}

private struct ServerErrorBody: Decodable {
    let error: String
    let code: String?
}

private struct CredentialResponse: Decodable {
    let credential: JarvisCredential
}

private struct TargetPatch: Encodable {
    let values: [String: Int?]

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: DynamicCodingKey.self)
        for (key, value) in values {
            try container.encode(value, forKey: DynamicCodingKey(stringValue: key)!)
        }
    }
}

private struct MemoryPatch: Encodable {
    let text: String
}

public enum JarvisSettingsLogic {
    public static let memoryCacheVersion = 2
    public static let memoryPageSize = 50
    public static let maximumMemoryOffset = 10_000
    public static let maximumMemoryQueryBytes = 200
    public static let maximumMemoryTextBytes = 2_000

    public static func filter(
        _ rows: [String],
        labels: [String: String],
        query: String,
        language: JarvisAppLanguage
    ) -> [String] {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
            .folding(options: [.caseInsensitive, .diacriticInsensitive], locale: language.locale)
        guard !term.isEmpty else { return rows }
        return rows.filter {
            labels[$0]?.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: language.locale)
                .contains(term) == true
        }
    }

    /// Search terms (English and Danish) that redirect general Settings search to Proactive > Settings
    /// without duplicating any proactive options inside general Settings.
    public static let proactiveRedirectSearchTerms: [String] = [
        "proactive", "proaktiv", "proaktive",
        "people and topics on x", "personer og emner pa x", "x updates", "x watch", "x-opdateringer",
        "quiet hours", "stille timer", "stilletid",
        "proactive sources", "kilder", "news feeds", "nyhedsfeeds",
        "background location", "baggrundslokation", "location", "lokation", "placering",
        "lokationsindstillinger", "placeringsindstillinger",
        "daily turns", "monthly budget", "budget", "review routine", "rutine",
    ]

    private static let proactiveRedirectCompanionWords: [String] = [
        "settings", "setting", "indstillinger", "indstilling",
    ]

    private static let proactiveRedirectQualifierWords: [String] = [
        "proactive", "proaktiv", "proaktive",
    ]

    private static let proactiveRedirectStopWords: Set<String> = [
        "and", "og", "on", "pa", "for", "i", "til",
    ]

    public static func matchesProactiveRedirect(query: String, language: JarvisAppLanguage) -> Bool {
        let queryTokens = searchTokens(query, locale: language.locale)
        guard !queryTokens.isEmpty else { return false }
        // Avoid single-letter noise while keeping explicit "x" searches.
        if queryTokens.count == 1, queryTokens[0].count == 1 {
            return queryTokens[0] == "x"
        }
        return proactiveRedirectSearchTerms.contains { candidate in
            let candidateTokens = searchTokens(candidate, locale: language.locale)
            // Keep bare "watch" from hijacking Watch queries; require explicit "x" for "x watch".
            if candidateTokens == ["x", "watch"], !queryTokens.contains("x") {
                return false
            }
            var matchedTopicWord = false
            for token in queryTokens {
                let matchesTopic = candidateTokens.contains { word in
                    !proactiveRedirectStopWords.contains(word) && tokenMatchesWord(token, word)
                }
                if matchesTopic {
                    matchedTopicWord = true
                    continue
                }
                let matchesStop = candidateTokens.contains { word in
                    proactiveRedirectStopWords.contains(word) && tokenMatchesWord(token, word)
                }
                let matchesCompanion = proactiveRedirectCompanionWords.contains { tokenMatchesWord(token, $0) }
                let matchesQualifier = proactiveRedirectQualifierWords.contains { tokenMatchesWord(token, $0) }
                guard matchesStop || matchesCompanion || matchesQualifier else {
                    return false
                }
            }
            return matchedTopicWord
        }
    }

    private static func searchTokens(_ text: String, locale: Locale) -> [String] {
        text.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: locale)
            .split { !$0.isLetter && !$0.isNumber }
            .map(String.init)
    }

    private static func tokenMatchesWord(_ token: String, _ word: String) -> Bool {
        if token.count == 1 {
            return token == "x" && word == "x"
        }
        return word.hasPrefix(token)
    }

    /// Appearance colours that a null puts back to their default.
    private static let clearableColorKeys: Set<String> = Set(
        ["accent", "accent-secondary", "card-glow-color"] + JarvisFactoryColorRole.allCases.map(\.settingKey)
    )

    public static func changes(from saved: JarvisSettingsValue, to edited: JarvisSettingsValue) -> JarvisSettingsPatch? {
        guard case .object(let savedAreas) = saved, case .object(let editedAreas) = edited else { return nil }
        var areas: [String: [String: JarvisSettingsValue]] = [:]
        for (area, value) in editedAreas {
            guard case .object(let editedValues) = value else { continue }
            let oldValues: [String: JarvisSettingsValue]
            if case .object(let previous) = savedAreas[area] { oldValues = previous } else { oldValues = [:] }
            if area == "roles" {
                for (role, roleValue) in editedValues {
                    guard case .object(let editedRole) = roleValue else { continue }
                    let oldRole: [String: JarvisSettingsValue]
                    if case .object(let previous) = oldValues[role] { oldRole = previous } else { oldRole = [:] }
                    let changedFields = editedRole.filter { oldRole[$0.key] != $0.value }
                    if !changedFields.isEmpty {
                        areas["roles", default: [:]][role] = .object(changedFields)
                    }
                }
            } else {
                for (key, newValue) in editedValues where oldValues[key] != newValue {
                    if area == "appearance", clearableColorKeys.contains(key),
                       oldValues[key] == nil, newValue == .null { continue }
                    if area == "appearance", oldValues[key] == nil,
                       let control = JarvisMaterialControl(rawValue: key), newValue.integerValue == control.defaultPercent { continue }
                    if area == "appearance", key == "card-glow", oldValues[key] == nil, newValue == .string("primary") { continue }
                    areas[area, default: [:]][key] = newValue
                }
            }
        }
        return areas.isEmpty ? nil : JarvisSettingsPatch(areas: areas)
    }

    public static func validSettingsFieldValue(
        _ value: JarvisSettingsValue,
        options: [String]? = nil,
        maximumLength: Int? = nil,
        numericBounds: ClosedRange<Double>? = nil,
        integerOnly: Bool = false,
        allowEmpty: Bool = true
    ) -> Bool {
        switch value {
        case .string(let value):
            return (allowEmpty || !value.isEmpty) &&
                value.utf16.count <= (maximumLength ?? 2_000) &&
                !value.unicodeScalars.contains(where: {
                    $0.value < 0x20 && $0 != "\n" && $0 != "\r" && $0 != "\t"
                }) &&
                (options?.isEmpty != false || options?.contains(value) == true)
        case .integer(let value):
            guard let numericBounds else { return false }
            return numericBounds.contains(Double(value))
        case .number(let value):
            guard let numericBounds, value.isFinite else { return false }
            return numericBounds.contains(value) && (!integerOnly || value.rounded() == value)
        case .boolean:
            return options == nil && numericBounds == nil
        case .object, .array, .null:
            return false
        }
    }

    public static func validateSettingsPatch(
        _ patch: JarvisSettingsPatch,
        appearanceRegistry: JarvisSettingsValue? = nil
    ) throws {
        guard !patch.areas.isEmpty else { throw JarvisSettingsClientError.invalidRequest }
        let roles: Set<String> = ["chat", "vision", "research", "image", "voice", "embedding", "codex", "copilot"]
        let reasoning: [String] = ["none", "minimal", "low", "medium", "high", "xhigh"]
        for (area, fields) in patch.areas {
            guard !fields.isEmpty else { throw JarvisSettingsClientError.invalidRequest }
            if area == "roles" {
                for (role, value) in fields {
                    guard roles.contains(role), case .object(let roleFields) = value, !roleFields.isEmpty,
                          roleFields.allSatisfy({ key, value in
                              switch key {
                              case "model":
                                  validSettingsFieldValue(value, maximumLength: 128, allowEmpty: false)
                              case "reasoningEffort":
                                  validSettingsFieldValue(value, options: reasoning)
                              default:
                                  false
                              }
                          }) else {
                        throw JarvisSettingsClientError.invalidRequest
                    }
                }
                continue
            }
            for (key, value) in fields {
                let valid: Bool
                switch (area, key) {
                case ("appearance", "themes"):
                    valid = validSavedThemes(value)
                case ("appearance", "theme-id"):
                    valid = value == .null || value.stringValue.map(JarvisSavedTheme.isValidID) == true
                case ("appearance", _) where appearanceRegistry != nil:
                    valid = validAppearanceValue(value, schema: appearanceRegistry?[key]?["schema"])
                case ("appearance", _) where JarvisMaterialControl(rawValue: key) != nil:
                    valid = value.integerValue.map { (0...100).contains($0) } == true
                case ("appearance", "app-icon"):
                    valid = value.stringValue.map { ["orange", "red", "teal", "blue", "violet"].contains($0) } == true
                case ("appearance", "opening-screen"), ("appearance", "background-motion"):
                    valid = value.booleanValue != nil
                case ("appearance", "card-glow"):
                    valid = value.stringValue.flatMap(JarvisCardGlow.init(rawValue:)) != nil
                case ("appearance", "radius"):
                    valid = validSettingsFieldValue(value, numericBounds: 0...JarvisDesignTokens.Radius.maximumSetting)
                case ("appearance", "density"):
                    valid = validSettingsFieldValue(value, options: ["compact", "cosy", "standard", "spacious", "comfortable"],
                                                    allowEmpty: false)
                case ("appearance", "glow"):
                    valid = validSettingsFieldValue(value, numericBounds: 0...1)
                case ("appearance", "background"):
                    valid = validSettingsFieldValue(value, options: ["living-aurora", "daylight-studio"], allowEmpty: false)
                case ("appearance", "motion"):
                    valid = validSettingsFieldValue(value, options: ["full", "calm", "reduced"], allowEmpty: false)
                case ("appearance", "theme"):
                    valid = validSettingsFieldValue(value, options: ["light", "dark", "system"])
                case ("appearance", _) where clearableColorKeys.contains(key):
                    valid = value == .null || value.stringValue.map {
                        $0.utf8.count == 7 && matches($0, pattern: #"^#[a-fA-F0-9]{6}$"#)
                    } == true
                case ("personality", "responseStyle"):
                    valid = validSettingsFieldValue(value, options: ["concise", "balanced", "detailed"])
                case ("homeBrief", "instruction"), ("homeBriefing", "instruction"):
                    valid = validSettingsFieldValue(value, maximumLength: 2_000)
                case ("identity", "description"), ("aboutMe", "text"):
                    valid = validSettingsFieldValue(value, maximumLength: 3_000)
                case ("personality", "modeInstructions"):
                    if case .object(let modes) = value {
                        valid = !modes.isEmpty && modes.allSatisfy { mode, text in
                            mode == "present" && validSettingsFieldValue(text, maximumLength: 2_000)
                        }
                    } else { valid = false }
                case ("presentation", "showWork"):
                    valid = validSettingsFieldValue(value)
                case ("voice", "minimizeWindowsOnVoiceStart"):
                    valid = validSettingsFieldValue(value)
                case ("voice", "sharedViewInstruction"):
                    valid = validSettingsFieldValue(value, maximumLength: 2_000)
                case ("decisions", "provider"):
                    valid = validSettingsFieldValue(value, options: ["jev", "microsoft"])
                case ("jarvis", "reasoning"):
                    valid = validSettingsFieldValue(value, options: reasoning)
                case ("codex", "reasoning"):
                    valid = validSettingsFieldValue(value, options: ["default"] + reasoning)
                case ("jarvis", "model"), ("codex", "model"), ("copilot", "model"):
                    valid = validSettingsFieldValue(value, maximumLength: 128, allowEmpty: false)
                case ("location", "city"):
                    valid = validSettingsFieldValue(value, maximumLength: 100) &&
                        stringValue(value).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) == $0 } == true
                case ("location", "latitude"):
                    valid = value == .null || validSettingsFieldValue(value, numericBounds: -90...90)
                case ("location", "longitude"):
                    valid = value == .null || validSettingsFieldValue(value, numericBounds: -180...180)
                case ("location", "permission"):
                    valid = validSettingsFieldValue(value, options: ["unknown", "not_determined", "granted", "denied", "restricted"])
                case ("location", "observedAt"):
                    valid = value == .null || value.stringValue.map { $0.utf8.count <= 40 && validISO8601Date($0) } == true
                case ("memory", "automaticCapture"), ("memory", "captureHealthAndFinance"):
                    if case .boolean = value { valid = true } else { valid = false }
                case ("memory", "searchTopK"):
                    valid = validSettingsFieldValue(value, numericBounds: 1...8, integerOnly: true)
                case ("memory", "similarityThreshold"), ("memory", "graphTextSimilarityThreshold"):
                    valid = validSettingsFieldValue(value, numericBounds: 0...1)
                case ("research", "depth"):
                    valid = validSettingsFieldValue(value, options: ["quick", "standard", "deep"])
                case ("homeBrief", "maxVisibleLines"), ("research", "maxSources"),
                     ("global", "maxParallelTasks"), ("global", "maxCheckAttempts"),
                     ("global", "screenShareDailyFrameCap"), ("global", "visionDailyBudgetUsd"),
                     ("global", "conversationSummaryDailyLimit"), ("newProjects", "maxParallelTasks"):
                    guard let bounds = numericBounds(area: area, key: key) else {
                        throw JarvisSettingsClientError.invalidRequest
                    }
                    valid = validSettingsFieldValue(
                        value,
                        numericBounds: bounds,
                        integerOnly: !(area == "global" && key == "visionDailyBudgetUsd")
                    )
                case ("newProjects", "owner"):
                    valid = validSettingsFieldValue(value, options: nil, maximumLength: 39, allowEmpty: false) &&
                        stringValue(value).map { matches($0, pattern: #"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$"#) } == true
                case ("newProjects", "templatesRepository"):
                    valid = validSettingsFieldValue(value, maximumLength: 140, allowEmpty: false) &&
                        stringValue(value).map { matches($0, pattern: #"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?/[A-Za-z0-9._-]{1,100}$"#) } == true
                case ("newProjects", "defaultBranch"):
                    valid = validGitBranch(value)
                case ("newProjects", "visibility"):
                    valid = validSettingsFieldValue(value, options: ["private", "public"])
                case ("newProjects", "defaultAgent"):
                    valid = validSettingsFieldValue(value, options: ["codex", "copilot"])
                case ("newProjects", "policy"):
                    valid = validSettingsFieldValue(value, options: ["deliver_pr", "complete_without_deployment"])
                case ("calendar", "workMirrorEmail"):
                    valid = Self.validWorkMirrorEmail(value)
                case ("calendar", "workMirrorPrivate"), ("calendar", "eventAlerts"):
                    valid = validSettingsFieldValue(value)
                default:
                    valid = false
                }
                guard valid else { throw JarvisSettingsClientError.invalidRequest }
            }
        }
    }

    /// `appearance.themes`: at most 24 well-formed entries with unique ids (ignoring case) and look values only.
    static func validSavedThemes(_ value: JarvisSettingsValue) -> Bool {
        guard case .array(let entries) = value, entries.count <= JarvisSavedTheme.maximumCount else { return false }
        var seen = Set<String>()
        for entry in entries {
            guard case .object(let fields) = entry, Set(fields.keys) == ["id", "name", "values"],
                  let theme = JarvisSavedTheme(entry), case .object(let values)? = fields["values"],
                  values.keys.allSatisfy(JarvisSavedTheme.valueKeys.contains),
                  let name = fields["name"]?.stringValue, JarvisSavedTheme.isValidName(name),
                  seen.insert(theme.id.lowercased()).inserted else { return false }
        }
        return true
    }

    private static func validAppearanceValue(_ value: JarvisSettingsValue, schema: JarvisSettingsValue?) -> Bool {
        switch schema?["type"] {
        case .string("boolean"):
            return value.booleanValue != nil
        case .string("string"):
            guard case .array(let options)? = schema?["enum"] else { return false }
            return value.stringValue != nil && options.contains(value)
        case .string("number"), .string("integer"):
            guard let number = value.numberValue,
                  let minimum = schema?["minimum"]?.numberValue,
                  let maximum = schema?["maximum"]?.numberValue else { return false }
            return number >= minimum && number <= maximum
                && (schema?["type"] != .string("integer") || value.integerValue != nil)
        case .array(let types) where types == [.string("string"), .string("null")]:
            guard value != .null else { return true }
            guard let text = value.stringValue else { return false }
            // A nullable string follows its own pattern and length (the backdrop picture's revision); without one it
            // is a #RRGGBB colour.
            let pattern = schema?["pattern"]?.stringValue ?? #"^#[a-fA-F0-9]{6}$"#
            let minimum = schema?["minLength"]?.integerValue ?? 0
            let maximum = schema?["maxLength"]?.integerValue ?? 7
            return (minimum...max(minimum, maximum)).contains(text.utf8.count) && matches(text, pattern: pattern)
        default:
            return false
        }
    }

    public static func validOption(_ value: String, options: [String]) -> Bool {
        options.contains(value)
    }

    public static func validTarget(_ value: Int?, bound: JarvisTargetBound) -> Bool {
        guard bound.min >= 0, bound.max >= bound.min else { return false }
        guard let value else { return true }
        return (bound.min...bound.max).contains(value)
    }

    public static func validateTargets(
        _ values: [String: Int?],
        keys: Set<String>,
        bounds: [String: JarvisTargetBound]
    ) throws {
        guard !values.isEmpty,
              values.keys.allSatisfy(keys.contains),
              values.keys.allSatisfy({ key in
                  guard let bound = bounds[key] else { return false }
                  return validTarget(values[key] ?? nil, bound: bound)
              }) else {
            throw JarvisSettingsClientError.invalidRequest
        }
    }

    public static func validDeploymentInput(model: String, version: String, sku: String, capacity: Int) -> Bool {
        model == model.trimmingCharacters(in: .whitespacesAndNewlines) &&
            model.utf8.count <= 128 && !model.isEmpty &&
            !model.unicodeScalars.contains(where: { $0.value < 0x20 }) &&
            matches(version, pattern: #"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$"#) &&
            matches(sku, pattern: #"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$"#) &&
            (1...100_000).contains(capacity)
    }

    public static func validDeploymentName(_ name: String) -> Bool {
        matches(name, pattern: #"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$"#)
    }

    public static func validCredentialName(_ name: String) -> Bool {
        matches(name, pattern: #"^[a-z0-9][a-z0-9-]{0,63}$"#)
    }

    public static func validMemoryPage(offset: Int, limit: Int) -> Bool {
        (0...maximumMemoryOffset).contains(offset) && (1...memoryPageSize).contains(limit)
    }

    public static func memoryCacheScope(queryDigest: String, offset: Int) -> String {
        "memory:v\(memoryCacheVersion):\(queryDigest):\(offset)"
    }

    public static func validMemoryID(_ id: String) -> Bool {
        matches(id, pattern: #"^[1-9][0-9]{0,18}$"#) &&
            Int64(id).map { $0 > 0 } == true
    }

    public static func validMemoryText(_ text: String) -> Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            text.utf8.count <= maximumMemoryTextBytes &&
            !text.unicodeScalars.contains(where: { $0.value < 0x20 && $0 != "\n" && $0 != "\r" && $0 != "\t" })
    }

    public static func numericBounds(area: String, key: String) -> ClosedRange<Double>? {
        switch (area, key) {
        case ("homeBrief", "maxVisibleLines"): 1...6
        case ("research", "maxSources"): 1...50
        case ("global", "maxParallelTasks"): 1...100
        case ("global", "maxCheckAttempts"): 0...10
        case ("global", "screenShareDailyFrameCap"): 1...300
        case ("global", "visionDailyBudgetUsd"): 0...100
        case ("global", "conversationSummaryDailyLimit"): 0...48
        case ("newProjects", "maxParallelTasks"): 1...100
        case ("memory", "searchTopK"): 1...8
        case ("memory", "similarityThreshold"), ("memory", "graphTextSimilarityThreshold"): 0...1
        default: nil
        }
    }

    /// Empty switches the mirror off. Otherwise the backend's own shape: no outer spaces or control characters, one @ and a dot.
    public static func validWorkMirrorEmail(_ value: String) -> Bool {
        guard value.utf16.count <= 254 else { return false }
        if value.isEmpty { return true }
        guard value == value.trimmingCharacters(in: .whitespacesAndNewlines),
              !value.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7f }) else { return false }
        return matches(value, pattern: #"^[^\s@]+@[^\s@]+\.[^\s@]+$"#)
    }

    private static func validWorkMirrorEmail(_ value: JarvisSettingsValue) -> Bool {
        stringValue(value).map { validWorkMirrorEmail($0) } == true
    }

    private static func validGitBranch(_ value: JarvisSettingsValue) -> Bool {
        guard case .string(let branch) = value,
              !branch.isEmpty,
              branch.utf16.count <= 255,
              branch.unicodeScalars.allSatisfy({ $0.value > 0x20 }),
              !matches(branch, pattern: #"[~^:?*\\\[\]]"#),
              !branch.contains(".."),
              !branch.contains("@{"),
              branch != "@",
              !branch.hasPrefix("-"),
              !branch.hasPrefix("/"),
              !branch.hasSuffix("/"),
              !branch.contains("//"),
              !branch.hasSuffix("."),
              !branch.split(separator: "/", omittingEmptySubsequences: false).contains(where: {
                  $0.hasPrefix(".") || $0.hasSuffix(".lock")
              }) else { return false }
        return true
    }

    private static func stringValue(_ value: JarvisSettingsValue) -> String? {
        guard case .string(let string) = value else { return nil }
        return string
    }

    private static func matches(_ value: String, pattern: String) -> Bool {
        value.range(of: pattern, options: .regularExpression) != nil
    }

}

private func validISO8601Date(_ value: String) -> Bool {
    let fractional = ISO8601DateFormatter()
    fractional.formatOptions.insert(.withFractionalSeconds)
    return fractional.date(from: value) != nil || ISO8601DateFormatter().date(from: value) != nil
}

public struct JarvisSettingsEditState: Equatable, Sendable {
    public private(set) var saved: JarvisSettingsValue
    public private(set) var value: JarvisSettingsValue

    public init(_ value: JarvisSettingsValue) {
        saved = value
        self.value = value
    }

    public var changes: JarvisSettingsPatch? {
        JarvisSettingsLogic.changes(from: saved, to: value)
    }

    public var isDirty: Bool { changes != nil }

    public mutating func set(_ value: JarvisSettingsValue, area: String, key: String) {
        set(value, path: [area, key])
    }

    public mutating func set(_ value: JarvisSettingsValue, path: [String]) {
        guard (2...3).contains(path.count), case .object(var areas) = self.value else { return }
        if path.count == 2 {
            var fields: [String: JarvisSettingsValue]
            if case .object(let current) = areas[path[0]] {
                fields = current
            } else {
                fields = [:]
            }
            fields[path[1]] = value
            areas[path[0]] = .object(fields)
        } else {
            var areaFields: [String: JarvisSettingsValue]
            if case .object(let current) = areas[path[0]] {
                areaFields = current
            } else {
                areaFields = [:]
            }
            var nestedFields: [String: JarvisSettingsValue]
            if case .object(let current) = areaFields[path[1]] {
                nestedFields = current
            } else {
                nestedFields = [:]
            }
            nestedFields[path[2]] = value
            areaFields[path[1]] = .object(nestedFields)
            areas[path[0]] = .object(areaFields)
        }
        self.value = .object(areas)
    }

    public mutating func markSaved(_ value: JarvisSettingsValue) {
        saved = value
        self.value = value
    }
}

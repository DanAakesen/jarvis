import Foundation

public struct WorkspaceWindow: Codable, Equatable, Sendable {
    public let viewId: String
    public let title: String

    public let front: Bool?

    public init(viewId: String, title: String, front: Bool? = nil) {
        self.viewId = viewId
        self.title = title
        self.front = front
    }
}

public struct WorkspaceDevice: Codable, Equatable, Sendable {
    public let kind: Kind
    public let label: String?
    public let appleMaps: Bool?
    public let appleMapsNearby: Bool?
    public let appleMapsNearest: Bool?
    public let preciseLocation: Bool?
    public let messageDraft: Bool?
    public let messageDraftRevision: String?

    public enum Kind: String, Codable, Equatable, Sendable {
        case phone
    }

    public init(kind: Kind = .phone, label: String? = nil, appleMaps: Bool? = nil, appleMapsNearby: Bool? = nil,
                appleMapsNearest: Bool? = nil, preciseLocation: Bool? = nil, messageDraft: Bool? = nil,
                messageDraftRevision: String? = nil) {
        self.kind = kind
        self.label = label
        self.appleMaps = appleMaps
        self.appleMapsNearby = appleMapsNearby
        self.appleMapsNearest = appleMapsNearest
        self.preciseLocation = preciseLocation
        self.messageDraft = messageDraft
        self.messageDraftRevision = messageDraftRevision
    }
}

/// Returned only for an explicitly requested current-location lookup. Maps receipts carry no coordinates.
public struct WorkspaceLocationReceipt: Encodable, Equatable, Sendable {
    public let latitude: Double
    public let longitude: Double
    public let accuracyMeters: Double
    public let observedAt: String
    public private(set) var streetAddress: String?

    public init?(latitude: Double, longitude: Double, accuracyMeters: Double, observedAt: Date, now: Date = Date()) {
        guard (-90...90).contains(latitude), (-180...180).contains(longitude),
              (0...50).contains(accuracyMeters), (0...10).contains(now.timeIntervalSince(observedAt)) else { return nil }
        self.latitude = latitude
        self.longitude = longitude
        self.accuracyMeters = accuracyMeters
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions.insert(.withFractionalSeconds)
        self.observedAt = formatter.string(from: observedAt)
    }

    public func resolvingStreetAddress(from addresses: AsyncStream<String>, within timeout: Duration = .seconds(2)) async throws -> Self {
        let formatted = try await withThrowingTaskGroup(of: String?.self) { group -> String? in
            group.addTask {
                for await address in addresses { return address }
                return nil
            }
            group.addTask {
                try await Task.sleep(for: timeout)
                return nil
            }
            defer { group.cancelAll() }
            return try await group.next() ?? nil
        }
        try Task.checkCancellation()
        guard let formatted else { return self }
        let address = formatted.components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }.joined(separator: ", ")
        guard !address.isEmpty, address.utf16.count <= 240,
              address.rangeOfCharacter(from: .controlCharacters) == nil else { return self }
        var result = self
        result.streetAddress = address
        return result
    }
}

public struct WorkspaceSnapshot: Codable, Equatable, Sendable {
    public let windows: [WorkspaceWindow]
    public let contextPanelOpen: Bool
    public let device: WorkspaceDevice?

    public init(
        windows: [WorkspaceWindow],
        contextPanelOpen: Bool,
        device: WorkspaceDevice? = nil
    ) {
        self.windows = windows
        self.contextPanelOpen = contextPanelOpen
        self.device = device
    }
}

public struct WorkspaceCommand: Decodable, Equatable, Sendable {
    public let commandId: String
    public let operation: String
    public let fields: [String: JSONValue]

    public var requestsCurrentLocation: Bool {
        operation == "current-location" && fields == ["target": .string("phone")]
    }

    public init(commandId: String, operation: String, fields: [String: JSONValue]) {
        self.commandId = commandId
        self.operation = operation
        self.fields = fields
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        var object = try container.decode([String: JSONValue].self)
        guard case .string(let commandId)? = object["commandId"],
              case .string(let operation)? = object["operation"],
              commandId.range(of: #"^[A-Za-z0-9_-]{1,128}$"#, options: .regularExpression) != nil,
              !operation.isEmpty,
              operation.utf8.count <= 64 else {
            throw DecodingError.dataCorruptedError(
                in: container,
                debugDescription: "Invalid workspace command"
            )
        }
        object.removeValue(forKey: "commandId")
        object.removeValue(forKey: "operation")
        self.commandId = commandId
        self.operation = operation
        self.fields = object
    }
}

public enum WorkspaceCommandOutcome: String, Codable, Equatable, Sendable {
    case refused
    case error
}

public enum WorkspaceEvent: Equatable, Sendable {
    case pendingConfirmationsChanged
    case activityChanged
    case factoryBoardChanged
    case settingsChanged
    case chatToolActivity(ChatToolActivity)
    case workspaceReady(sessionId: String, trustedBlobHost: String?)
    case workspaceCommand(
        command: WorkspaceCommand,
        expiresAtMilliseconds: Int64,
        trustedBlobHost: String?,
        sessionId: String?,
        delivery: HTMLDeliveryIdentity?
    )
    case workspaceCancel(commandId: String)
    case connectionInterrupted
    case unknown(name: String, data: String)
}

public enum JarvisWorkspaceClientError: Error, Equatable, Sendable {
    case invalidSnapshot
    case invalidAcknowledgement
    case invalidResponse
    case noActiveConnection
    case staleConnection
    case commandNoLongerPending
    case acknowledgementExpired
}

public struct WorkspaceReconnectPolicy: Sendable {
    public let initialDelay: Duration
    public let maximumDelay: Duration

    public init(
        initialDelay: Duration = .seconds(1),
        maximumDelay: Duration = .seconds(30)
    ) {
        let hardMaximum = min(max(maximumDelay, .milliseconds(1)), .seconds(30))
        self.maximumDelay = hardMaximum
        self.initialDelay = min(max(initialDelay, .milliseconds(1)), hardMaximum)
    }

    public func delay(afterAttempt attempt: Int) -> Duration {
        var delay = initialDelay
        guard attempt > 1 else { return delay }
        for _ in 1..<attempt {
            if delay >= maximumDelay { return maximumDelay }
            delay = min(delay + delay, maximumDelay)
        }
        return delay
    }
}

public protocol WorkspaceClock: Sendable {
    func now() async -> Date
    func sleep(for duration: Duration) async throws
}

public struct ContinuousWorkspaceClock: WorkspaceClock {
    public init() {}

    public func now() async -> Date { Date() }

    public func sleep(for duration: Duration) async throws {
        try await Task.sleep(for: duration)
    }
}

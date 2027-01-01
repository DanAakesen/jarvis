import Foundation

public enum ConfirmationDecision: String, Codable, Sendable {
    case approve
    case reject
}

public enum ConfirmationActionKind: String, Codable, Sendable {
    case merge, delete
    case sendMail = "send_mail"
    case calendarChange = "calendar_change"
    case createRepository = "create_repository"
    case computerUse = "computer_use"
    case spendMoney = "spend_money"
    case modelDeployment = "model_deployment"
    case other
}

public struct PendingConfirmation: Codable, Equatable, Sendable {
    public let id: String
    public let actionKind: ConfirmationActionKind
    public let summary: String
    public let expiresAt: String
    public private(set) var canChange: Bool? = nil
}

public struct PendingConfirmations: Codable, Equatable, Sendable {
    public let confirmations: [PendingConfirmation]
    public let updatedAt: String
    public private(set) var questions: [JarvisNotificationQuestion]? = nil
    public private(set) var notificationActions: Bool? = nil
}

public enum JarvisApprovalsClientError: Error, Equatable, Sendable {
    case invalidConfirmationID
    case invalidResponse
    case confirmationUnavailable
}

/// The confirmation subset of the existing Now routes, not a general Now-feed client.
public final class JarvisApprovalsClient: Sendable {
    let client: JarvisClient

    public init(client: JarvisClient) { self.client = client }

    public func pendingConfirmations() async throws -> PendingConfirmations {
        let response = try await client.performAuthenticatedRequest(
            method: .get, path: ["now"], idempotent: true
        )
        return try Self.parse(response)
    }

    /// Conditional read for the repository layer.
    public func fetchPending(validator: String?) async throws -> JarvisFetchResult<PendingConfirmations> {
        try await client.conditionalGet(path: ["now"], validator: validator) { try Self.parse($0) }
    }

    private static func parse(_ response: HTTPResponse) throws -> PendingConfirmations {
        guard response.statusCode == 200, response.body.count <= 1024 * 1024,
              let result = try? JSONDecoder().decode(PendingConfirmations.self, from: response.body),
              result.confirmations.count <= 11,
              result.confirmations.filter({ $0.actionKind == .calendarChange }).count <= 1,
              result.confirmations.filter({ $0.actionKind != .calendarChange }).count <= 10,
              Self.validTime(result.updatedAt),
              result.confirmations.allSatisfy({
                  Self.validID($0.id) && !$0.summary.isEmpty &&
                  $0.summary.utf16.count <= ($0.actionKind == .calendarChange ? 40_000 : 4_000) &&
                  Self.validTime($0.expiresAt)
              }) else {
            throw JarvisApprovalsClientError.invalidResponse
        }
        return result
    }

    public func resolveConfirmation(id: String, decision: ConfirmationDecision) async throws {
        guard Self.validID(id) else { throw JarvisApprovalsClientError.invalidConfirmationID }
        do {
            let response = try await client.performAuthenticatedRequest(
                method: .post,
                path: ["now", "confirmations", id],
                body: try JSONEncoder().encode(DecisionRequest(decision: decision)),
                idempotent: false
            )
            guard response.statusCode == 204 else { throw JarvisApprovalsClientError.invalidResponse }
        } catch JarvisClientError.httpStatus(404) {
            throw JarvisApprovalsClientError.confirmationUnavailable
        }
    }

    public func answerReminder(_ action: JarvisReminderAction,
                               beforeSend: (@Sendable () async throws -> Void)? = nil) async throws -> JarvisReminderOutcome {
        let response = try await client.performAuthenticatedRequest(
            method: .post,
            path: ["now", "reminders", action.id],
            body: try JSONEncoder().encode(["decision": action.decision.rawValue]),
            idempotent: false,
            additionalSuccessStatuses: [404, 409, 502, 503, 504], beforeSend: beforeSend
        )
        return try JarvisReminderOutcome(response: response, decision: action.decision)
    }

    /// A failed first Now read leaves support unknown. Register the actual choices anyway. Only an old server's
    /// explicit refusal with every kind enabled can safely use the original registration without a mask.
    public func registerNotificationChoices(_ token: String, showActions: Bool, timeZone: String,
                                            enabled: Set<JarvisPushKind>, supported: Bool?) async throws -> Bool {
        if supported != false {
            do {
                try await registerDeviceToken(token, showActions: showActions, timeZone: timeZone,
                                              reminderActions: true, notificationKinds: enabled)
                return true
            } catch JarvisClientError.httpStatus(400) where supported == nil && enabled == Set(JarvisPushKind.allCases) {
                try Task.checkCancellation()
            }
        }
        try await registerDeviceToken(token, showActions: showActions, timeZone: timeZone, reminderActions: true)
        return false
    }

    public func registerDeviceToken(
        _ token: String,
        showActions: Bool,
        timeZone: String,
        reminderActions: Bool = false,
        notificationKinds: Set<JarvisPushKind>? = nil
    ) async throws {
        guard Self.validDeviceToken(token) else { throw JarvisApprovalsClientError.invalidResponse }
        let response = try await client.performAuthenticatedRequest(
            method: .post,
            path: ["ios", "approval-notifications"],
            body: try JSONEncoder().encode(DeviceTokenRegistration(
                deviceToken: token.lowercased(),
                showActions: showActions,
                timeZone: timeZone,
                reminderActions: reminderActions ? true : nil,
                notificationKinds: notificationKinds.map { enabled in JarvisPushKind.allCases.filter { enabled.contains($0) } }
            )),
            idempotent: true
        )
        guard response.statusCode == 204 else { throw JarvisApprovalsClientError.invalidResponse }
    }

    public func unregisterDeviceToken(_ token: String) async throws {
        guard Self.validDeviceToken(token) else { throw JarvisApprovalsClientError.invalidResponse }
        let response = try await client.performAuthenticatedRequest(
            method: .delete,
            path: ["ios", "approval-notifications"],
            body: try JSONEncoder().encode(DeviceTokenRemoval(deviceToken: token.lowercased())),
            idempotent: true
        )
        guard response.statusCode == 204 else { throw JarvisApprovalsClientError.invalidResponse }
    }

    static func validID(_ value: String) -> Bool {
        value.utf8.count == 43 && value.range(of: #"^[A-Za-z0-9_-]{43}$"#, options: .regularExpression) != nil
    }

    private static func validTime(_ value: String) -> Bool {
        let formatter = ISO8601DateFormatter()
        if formatter.date(from: value) != nil { return true }
        formatter.formatOptions.insert(.withFractionalSeconds)
        return formatter.date(from: value) != nil
    }

    private static func validDeviceToken(_ value: String) -> Bool {
        value.range(of: #"^(?:[0-9a-f]{2}){32,256}$"#, options: .regularExpression) != nil
    }
}

private struct DecisionRequest: Encodable {
    let decision: ConfirmationDecision
}

private struct DeviceTokenRegistration: Encodable {
    let deviceToken: String
    let showActions: Bool
    let timeZone: String
    let reminderActions: Bool?
    let notificationKinds: [JarvisPushKind]?
}

private struct DeviceTokenRemoval: Encodable {
    let deviceToken: String
}

import Foundation

/// A capability for one occurrence. The finding is only a destination, never a write key.
public struct JarvisReminderAction: Sendable, Equatable {
    public static let category = "jarvis.reminder"

    public enum Decision: String, Sendable, CaseIterable {
        case done, inOneHour = "in_one_hour", tomorrow

        public var identifier: String { JarvisReminderAction.category + "." + rawValue }

        public var title: String {
            switch self {
            case .done: "Done"
            case .inOneHour: "In 1 hour"
            case .tomorrow: "Tomorrow"
            }
        }
    }

    public let id: String
    public let decision: Decision

    init?(occurrence: String, decision: Decision) {
        guard UUID(uuidString: occurrence) != nil else { return nil }
        self.id = occurrence
        self.decision = decision
    }

    public init?(category: String, identifier: String, userInfo: [AnyHashable: Any]) {
        guard category == Self.category,
              let decision = Decision.allCases.first(where: { $0.identifier == identifier }),
              let id = userInfo["reminderActionID"] as? String, UUID(uuidString: id) != nil,
              let item = userInfo["proactiveItemID"] as? String, UUID(uuidString: item) != nil,
              userInfo["calendarEventID"] == nil, userInfo["calendarID"] == nil else { return nil }
        self.init(occurrence: id, decision: decision)
    }
}

public enum JarvisReminderOutcome: Equatable, Codable, Sendable {
    case done, alreadyDone, stopped, moved(Date), alreadyMoved(Date), gone, changed, tooLate, busy, unavailable, unverified

    public var canRetry: Bool { self == .busy || self == .unavailable }
    /// False when this answer does not say whether an earlier request landed.
    public var isSettled: Bool { !canRetry && self != .unverified }
    public var shouldOpenTasks: Bool {
        switch self {
        case .alreadyMoved, .stopped, .gone, .changed, .tooLate, .unverified: true
        default: false
        }
    }

    init(response: HTTPResponse, decision: JarvisReminderAction.Decision) throws {
        struct Receipt: Decodable {
            let status: String
            let fireAt: String?
        }
        let invalid = JarvisApprovalsClientError.invalidResponse
        guard response.body.count <= 1024,
              let receipt = try? JSONDecoder().decode(Receipt.self, from: response.body) else {
            if [502, 503, 504].contains(response.statusCode) { self = .unavailable; return }
            throw invalid
        }
        switch (response.statusCode, receipt.status) {
        case (200, "done") where decision == .done: self = .done
        case (200, "already_done"): self = .alreadyDone
        case (200, "stopped"): self = .stopped
        case (200, "moved") where decision != .done, (409, "moved") where decision == .done:
            let formatter = ISO8601DateFormatter()
            formatter.formatOptions.insert(.withFractionalSeconds)
            guard let raw = receipt.fireAt,
                  let instant = formatter.date(from: raw) ?? ISO8601DateFormatter().date(from: raw)
            else { throw invalid }
            self = decision == .done ? .alreadyMoved(instant) : .moved(instant)
        case (404, "gone"): self = .gone
        case (409, "changed"): self = .changed
        case (409, "too_late"): self = .tooLate
        case (503, "busy"), (503, "completing"): self = .busy
        case (502, "unverified"): self = .unverified
        default: throw invalid
        }
    }

    public var message: String {
        switch self {
        case .done: "Task completed."
        case .alreadyDone: "Task already completed."
        case .stopped: "Reminder stopped. The task was left open."
        case .moved(let instant):
            "Reminder scheduled for \(instant.formatted(date: .abbreviated, time: .shortened))."
        case .alreadyMoved(let instant):
            "Task not marked done. Reminder already moved to \(instant.formatted(date: .abbreviated, time: .shortened))."
        case .gone: "This reminder is no longer available."
        case .changed: "This task or reminder changed. Check Tasks."
        case .tooLate: "That time is too late for this reminder. Check Tasks."
        case .busy: "Jarvis is still checking this reminder. Try again shortly."
        case .unavailable: "Couldn’t confirm the reminder change. Check Tasks."
        case .unverified: "Couldn’t confirm the change. Check Tasks."
        }
    }
}

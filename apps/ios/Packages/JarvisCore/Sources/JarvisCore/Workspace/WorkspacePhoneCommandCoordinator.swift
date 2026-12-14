import Foundation

/// Distinguishes workspace commands that require an active foreground iPhone (`current-location`, `apple-maps`)
/// from server-capable chat tools (which finish once on the backend even after disconnects) and synchronous UI commands.
public enum WorkspacePhoneCommandKind: String, Equatable, Sendable {
    case currentLocation = "current-location"
    case appleMaps = "apple-maps"

    public init?(operation: String) {
        self.init(rawValue: operation)
    }

    public var inactiveRefusalReason: String {
        switch self {
        case .currentLocation:
            return "Open Jarvis on the iPhone to get your current location."
        case .appleMaps:
            return "Open Jarvis on the iPhone to search Apple Maps."
        }
    }
}

public struct PendingPhoneCommand: Equatable, Sendable {
    public let commandId: String
    public let kind: WorkspacePhoneCommandKind
    public let expiresAtMilliseconds: Int64

    public init(commandId: String, kind: WorkspacePhoneCommandKind, expiresAtMilliseconds: Int64) {
        self.commandId = commandId
        self.kind = kind
        self.expiresAtMilliseconds = expiresAtMilliseconds
    }

    public var inactiveRefusalReason: String {
        kind.inactiveRefusalReason
    }
}

/// Tracks foreground phone-dependent workspace commands (`current-location`, `apple-maps`) so backgrounding the app
/// explicitly refuses in-flight commands before `/now/events` closes instead of dropping the socket and triggering
/// `outcomeUnknown` on the backend.
public struct WorkspacePhoneCommandCoordinator: Equatable, Sendable {
    public enum DispatchAction: Equatable, Sendable {
        case ignore
        case refuseImmediately(PendingPhoneCommand, reason: String)
        case startLookup(PendingPhoneCommand)
    }

    public private(set) var isBackgrounded = false
    public private(set) var pendingCommands: [String: PendingPhoneCommand] = [:]
    private var settledCommands: [String: Int64] = [:]

    public init() {}

    public mutating func begin(
        command: WorkspaceCommand,
        expiresAtMilliseconds: Int64,
        nowMilliseconds: Int64,
        isAppActive: Bool
    ) -> DispatchAction {
        guard let kind = WorkspacePhoneCommandKind(operation: command.operation) else {
            return .ignore
        }
        pruneSettled(nowMilliseconds: nowMilliseconds)
        let id = command.commandId
        guard pendingCommands[id] == nil,
              settledCommands[id] == nil,
              expiresAtMilliseconds > nowMilliseconds else {
            return .ignore
        }
        let pending = PendingPhoneCommand(
            commandId: id,
            kind: kind,
            expiresAtMilliseconds: expiresAtMilliseconds
        )
        if isBackgrounded || !isAppActive {
            settledCommands[id] = expiresAtMilliseconds
            return .refuseImmediately(pending, reason: pending.inactiveRefusalReason)
        }
        pendingCommands[id] = pending
        return .startLookup(pending)
    }

    /// Marks a pending command as settled right before its acknowledgement is sent so a concurrent background
    /// transition cannot send a second acknowledgement. Returns `nil` if already cancelled or drained.
    @discardableResult
    public mutating func claimForAcknowledgement(commandId: String) -> PendingPhoneCommand? {
        guard let pending = pendingCommands.removeValue(forKey: commandId) else {
            return nil
        }
        settledCommands[commandId] = pending.expiresAtMilliseconds
        return pending
    }

    /// Removes a pending command that ended without sending an acknowledgement (e.g. server cancel or local timeout).
    @discardableResult
    public mutating func cancel(commandId: String) -> PendingPhoneCommand? {
        pendingCommands.removeValue(forKey: commandId)
    }

    /// Transitions to background: marks `isBackgrounded = true` and drains all unexpired in-flight phone commands
    /// so the caller cancels their local lookups and refuses them (`outcome: .refused`) before closing `/now/events`.
    public mutating func suspendForBackground(nowMilliseconds: Int64) -> [PendingPhoneCommand] {
        isBackgrounded = true
        pruneSettled(nowMilliseconds: nowMilliseconds)
        let drained = pendingCommands.values
            .filter { $0.expiresAtMilliseconds > nowMilliseconds }
            .sorted { $0.commandId < $1.commandId }
        for command in drained {
            settledCommands[command.commandId] = command.expiresAtMilliseconds
        }
        pendingCommands.removeAll()
        return drained
    }

    public mutating func resumeFromBackground() {
        isBackgrounded = false
    }

    public mutating func connectionInterrupted() {
        pendingCommands.removeAll()
    }

    public mutating func reset() {
        isBackgrounded = false
        pendingCommands.removeAll()
        settledCommands.removeAll()
    }

    private mutating func pruneSettled(nowMilliseconds: Int64) {
        settledCommands = settledCommands.filter { $0.value > nowMilliseconds }
    }
}

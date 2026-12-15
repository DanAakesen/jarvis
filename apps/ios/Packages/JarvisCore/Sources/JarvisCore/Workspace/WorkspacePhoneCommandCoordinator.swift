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
    public let sessionId: String?

    public init(
        commandId: String,
        kind: WorkspacePhoneCommandKind,
        expiresAtMilliseconds: Int64,
        sessionId: String? = nil
    ) {
        self.commandId = commandId
        self.kind = kind
        self.expiresAtMilliseconds = expiresAtMilliseconds
        self.sessionId = sessionId
    }

    public var inactiveRefusalReason: String {
        kind.inactiveRefusalReason
    }
}

/// Tracks foreground phone-dependent workspace commands (`current-location`, `apple-maps`) so backgrounding the app
/// explicitly refuses in-flight commands and waits for all claimed, drained, and immediate-refusal acknowledgements
/// before `/now/events` closes instead of dropping the socket and triggering `outcomeUnknown` on the backend.
public struct WorkspacePhoneCommandCoordinator: Equatable, Sendable {
    public enum DispatchAction: Equatable, Sendable {
        case ignore
        case refuseImmediately(PendingPhoneCommand, reason: String)
        case startLookup(PendingPhoneCommand)
    }

    public private(set) var isBackgrounded = false
    public private(set) var isLocked = false
    public private(set) var pendingCommands: [String: PendingPhoneCommand] = [:]
    public private(set) var inFlightAcknowledgements: [String: PendingPhoneCommand] = [:]
    private var settledCommands: [String: Int64] = [:]

    /// True only when the app is neither backgrounded nor behind the lock cover.
    public var phoneLookupsAvailable: Bool {
        !isBackgrounded && !isLocked
    }

    public var hasInFlightAcknowledgements: Bool {
        !inFlightAcknowledgements.isEmpty
    }

    public init() {}

    /// Builds the device capability snapshot that matches what the phone can actually execute right now.
    /// Keeps `kind == .phone` so Voice/CarPlay and non-location workspace commands stay connected, while disabling
    /// phone-only Apple Maps and precise-location flags whenever the app is backgrounded, locked, or inactive so the
    /// server picks server-capable lookups up front instead of routing to the phone first.
    public func deviceCapabilities(label: String = "iPhone", isAppActive: Bool) -> WorkspaceDevice {
        let lookupsAvailable = phoneLookupsAvailable && isAppActive
        return WorkspaceDevice(
            kind: .phone,
            label: label,
            appleMaps: lookupsAvailable,
            appleMapsNearby: lookupsAvailable,
            appleMapsNearest: lookupsAvailable,
            preciseLocation: lookupsAvailable
        )
    }

    public mutating func begin(
        command: WorkspaceCommand,
        expiresAtMilliseconds: Int64,
        nowMilliseconds: Int64,
        isAppActive: Bool,
        sessionId: String? = nil
    ) -> DispatchAction {
        guard let kind = WorkspacePhoneCommandKind(operation: command.operation) else {
            return .ignore
        }
        pruneSettled(nowMilliseconds: nowMilliseconds)
        let id = command.commandId
        guard pendingCommands[id] == nil,
              inFlightAcknowledgements[id] == nil,
              settledCommands[id] == nil,
              expiresAtMilliseconds > nowMilliseconds else {
            return .ignore
        }
        let pending = PendingPhoneCommand(
            commandId: id,
            kind: kind,
            expiresAtMilliseconds: expiresAtMilliseconds,
            sessionId: sessionId
        )
        if !phoneLookupsAvailable || !isAppActive {
            settledCommands[id] = expiresAtMilliseconds
            inFlightAcknowledgements[id] = pending
            return .refuseImmediately(pending, reason: pending.inactiveRefusalReason)
        }
        pendingCommands[id] = pending
        return .startLookup(pending)
    }

    /// Moves a pending command into `inFlightAcknowledgements` right before `POST /ack` starts so a concurrent
    /// background transition neither sends a duplicate acknowledgement nor closes `/now/events` before this one ends.
    @discardableResult
    public mutating func claimForAcknowledgement(commandId: String) -> PendingPhoneCommand? {
        guard let pending = pendingCommands.removeValue(forKey: commandId) else {
            return nil
        }
        settledCommands[commandId] = pending.expiresAtMilliseconds
        inFlightAcknowledgements[commandId] = pending
        return pending
    }

    /// Marks an in-flight acknowledgement (claimed, drained, or immediate refusal) as finished.
    public mutating func finishAcknowledgement(commandId: String) {
        inFlightAcknowledgements.removeValue(forKey: commandId)
    }

    /// Removes a pending command that ended without sending an acknowledgement (e.g. server cancel or local timeout).
    @discardableResult
    public mutating func cancel(commandId: String) -> PendingPhoneCommand? {
        pendingCommands.removeValue(forKey: commandId)
    }

    /// Transitions to background: marks `isBackgrounded = true` and moves all unexpired in-flight phone commands
    /// into `inFlightAcknowledgements` so the caller cancels their local lookups and refuses them (`outcome: .refused`)
    /// before closing `/now/events`.
    public mutating func suspendForBackground(nowMilliseconds: Int64) -> [PendingPhoneCommand] {
        isBackgrounded = true
        pruneSettled(nowMilliseconds: nowMilliseconds)
        let drained = pendingCommands.values
            .filter { $0.expiresAtMilliseconds > nowMilliseconds }
            .sorted { $0.commandId < $1.commandId }
        for command in drained {
            settledCommands[command.commandId] = command.expiresAtMilliseconds
            inFlightAcknowledgements[command.commandId] = command
        }
        pendingCommands.removeAll()
        return drained
    }

    public mutating func resumeFromBackground() {
        isBackgrounded = false
    }

    /// Updates lock-cover state. Locking drains unexpired in-flight phone commands for explicit refusal without
    /// closing an active Voice `/now/events` connection.
    public mutating func setLocked(_ locked: Bool, nowMilliseconds: Int64) -> [PendingPhoneCommand] {
        isLocked = locked
        guard locked else { return [] }
        pruneSettled(nowMilliseconds: nowMilliseconds)
        let drained = pendingCommands.values
            .filter { $0.expiresAtMilliseconds > nowMilliseconds }
            .sorted { $0.commandId < $1.commandId }
        for command in drained {
            settledCommands[command.commandId] = command.expiresAtMilliseconds
            inFlightAcknowledgements[command.commandId] = command
        }
        pendingCommands.removeAll()
        return drained
    }

    public mutating func connectionInterrupted() {
        pendingCommands.removeAll()
    }

    public mutating func reset() {
        isBackgrounded = false
        isLocked = false
        pendingCommands.removeAll()
        inFlightAcknowledgements.removeAll()
        settledCommands.removeAll()
    }

    private mutating func pruneSettled(nowMilliseconds: Int64) {
        settledCommands = settledCommands.filter { $0.value > nowMilliseconds }
    }
}

/// Coordinates tracked phone-command acknowledgements and independent per-cycle background suspension drains so
/// `/now/events` never closes before claimed, drained, or immediate-refusal acks settle, and rapid
/// `background -> foreground -> background` transitions never cancel older acks or end a newer cycle's task lease.
@MainActor
public final class WorkspaceBackgroundSuspensionCoordinator {
    private struct TrackedAck {
        let wait: Task<Void, Never>
        let cancel: () -> Void
    }

    private var inFlightAcks: [UUID: TrackedAck] = [:]
    private var activeLeases: [UUID: @Sendable () -> Void] = [:]
    private var currentSuspendToken: UUID?
    private let drainTimeout: Duration
    private let sleep: @Sendable (Duration) async throws -> Void

    public init(
        drainTimeout: Duration = .seconds(4),
        sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) {
        self.drainTimeout = drainTimeout
        self.sleep = sleep
    }

    public var hasInFlightAcknowledgements: Bool { !inFlightAcks.isEmpty }
    public var activeSuspendToken: UUID? { currentSuspendToken }

    @discardableResult
    public func trackAcknowledgement(
        _ operation: @escaping @MainActor @Sendable () async -> Void
    ) -> Task<Void, Never> {
        let id = UUID()
        let work = Task<Void, Never> { @MainActor [weak self] in
            defer { self?.inFlightAcks.removeValue(forKey: id) }
            await operation()
        }
        inFlightAcks[id] = TrackedAck(wait: work, cancel: { work.cancel() })
        return work
    }

    @discardableResult
    public func trackThrowingAcknowledgement(
        _ operation: @escaping @MainActor @Sendable () async throws -> Void
    ) -> Task<Void, any Error> {
        let id = UUID()
        let work = Task<Void, any Error> { @MainActor in
            try await operation()
        }
        let wait = Task<Void, Never> { @MainActor [weak self] in
            _ = try? await work.value
            self?.inFlightAcks.removeValue(forKey: id)
        }
        inFlightAcks[id] = TrackedAck(wait: wait, cancel: { work.cancel() })
        return work
    }

    /// Starts an independent background suspension cycle with its own token and lease.
    /// Does not cancel older pending acknowledgements or interfere with another cycle's lease.
    @discardableResult
    public func beginSuspension(
        token: UUID = UUID(),
        endLease: @escaping @Sendable () -> Void,
        extraWork: (@MainActor @Sendable () async -> Void)? = nil,
        shouldCloseStream: @escaping @MainActor @Sendable () -> Bool,
        closeStream: @escaping @MainActor @Sendable () -> Void
    ) -> UUID {
        currentSuspendToken = token
        activeLeases[token] = endLease
        Task { @MainActor [weak self] in
            defer {
                if let self {
                    self.activeLeases.removeValue(forKey: token)
                    if self.currentSuspendToken == token {
                        self.currentSuspendToken = nil
                    }
                }
                endLease()
            }
            await self?.waitForDrain(extraWork: extraWork)
            if let self, self.currentSuspendToken == token, shouldCloseStream() {
                closeStream()
            }
        }
        return token
    }

    /// Marks foreground return so any still-draining earlier background cycle will finish its acks and end its own
    /// lease without closing the foreground stream.
    public func markForegroundResumed() {
        currentSuspendToken = nil
    }

    /// Handles synchronous OS background-task expiration for one exact suspension cycle.
    public func handleLeaseExpired(
        token: UUID,
        shouldCloseStream: () -> Bool,
        closeStream: () -> Void
    ) {
        activeLeases.removeValue(forKey: token)
        guard currentSuspendToken == token else { return }
        currentSuspendToken = nil
        if shouldCloseStream() {
            closeStream()
        }
    }

    /// Cancels all tracked acknowledgements and ends every active lease (session reset or runtime teardown only).
    public func cancelAll() {
        currentSuspendToken = nil
        let tracked = Array(inFlightAcks.values)
        inFlightAcks.removeAll()
        for item in tracked {
            item.cancel()
        }
        let leases = Array(activeLeases.values)
        activeLeases.removeAll()
        for endLease in leases {
            endLease()
        }
    }

    private func waitForDrain(
        extraWork: (@MainActor @Sendable () async -> Void)?
    ) async {
        guard !inFlightAcks.isEmpty || extraWork != nil else { return }
        let sleep = self.sleep
        let drainTimeout = self.drainTimeout
        let once = ResumeOnce()
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            let timerTask = Task {
                try? await sleep(drainTimeout)
                once.run { continuation.resume() }
            }
            Task { @MainActor [weak self] in
                defer {
                    timerTask.cancel()
                    once.run { continuation.resume() }
                }
                if let extraWork {
                    await extraWork()
                }
                var awaited = Set<UUID>()
                while let self, !Task.isCancelled {
                    let pending = self.inFlightAcks.filter { !awaited.contains($0.key) }
                    guard !pending.isEmpty else { break }
                    for (id, tracked) in pending {
                        awaited.insert(id)
                        await tracked.wait.value
                    }
                }
            }
        }
    }
}

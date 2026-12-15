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
    public private(set) var isAppActive = true
    public private(set) var pendingCommands: [String: PendingPhoneCommand] = [:]
    public private(set) var inFlightAcknowledgements: [String: PendingPhoneCommand] = [:]
    private var settledCommands: [String: Int64] = [:]

    /// True only when the app is active in the foreground and unlocked.
    public var phoneLookupsAvailable: Bool {
        !isBackgrounded && !isLocked && isAppActive
    }

    public var hasInFlightAcknowledgements: Bool {
        !inFlightAcknowledgements.isEmpty
    }

    public init() {}

    /// Builds the device capability snapshot that matches what the phone can actually execute right now.
    /// Keeps `kind == .phone` so Voice/CarPlay and non-location workspace commands stay connected, while omitting
    /// phone-only Apple Maps and precise-location flags (`nil`, never `false`, per `isWorkspaceDevice` contract)
    /// whenever the app is backgrounded, locked, or inactive so the server picks server-capable lookups up front.
    public func deviceCapabilities(label: String = "iPhone", isAppActive: Bool? = nil) -> WorkspaceDevice {
        let active = isAppActive ?? self.isAppActive
        let lookupsAvailable = !isBackgrounded && !isLocked && active
        let capability: Bool? = lookupsAvailable ? true : nil
        return WorkspaceDevice(
            kind: .phone,
            label: label,
            appleMaps: capability,
            appleMapsNearby: capability,
            appleMapsNearest: capability,
            preciseLocation: capability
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

    /// Transitions to background: marks `isBackgrounded = true` and `isAppActive = false`, and moves all unexpired
    /// in-flight phone commands into `inFlightAcknowledgements` so the caller cancels their local lookups and refuses
    /// them (`outcome: .refused`) before closing `/now/events`.
    public mutating func suspendForBackground(nowMilliseconds: Int64) -> [PendingPhoneCommand] {
        isBackgrounded = true
        isAppActive = false
        return drainUnexpiredPendingCommands(nowMilliseconds: nowMilliseconds)
    }

    public mutating func resumeFromBackground() {
        isBackgrounded = false
        isAppActive = true
    }

    /// Updates foreground active state (for example `.inactive` without Face ID lock during Control Center,
    /// Notification Center, app switcher, or system permission prompts). Going inactive drains unexpired in-flight
    /// phone commands without closing `/now/events`.
    public mutating func setAppActive(_ active: Bool, nowMilliseconds: Int64) -> [PendingPhoneCommand] {
        isAppActive = active
        if active {
            isBackgrounded = false
            return []
        }
        return drainUnexpiredPendingCommands(nowMilliseconds: nowMilliseconds)
    }

    /// Updates lock-cover state. Locking drains unexpired in-flight phone commands for explicit refusal without
    /// closing an active Voice `/now/events` connection.
    public mutating func setLocked(_ locked: Bool, nowMilliseconds: Int64) -> [PendingPhoneCommand] {
        isLocked = locked
        guard locked else { return [] }
        return drainUnexpiredPendingCommands(nowMilliseconds: nowMilliseconds)
    }

    public mutating func connectionInterrupted() {
        pendingCommands.removeAll()
    }

    public mutating func reset() {
        isBackgrounded = false
        isLocked = false
        isAppActive = true
        pendingCommands.removeAll()
        inFlightAcknowledgements.removeAll()
        settledCommands.removeAll()
    }

    private mutating func drainUnexpiredPendingCommands(nowMilliseconds: Int64) -> [PendingPhoneCommand] {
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

    private mutating func pruneSettled(nowMilliseconds: Int64) {
        settledCommands = settledCommands.filter { $0.value > nowMilliseconds }
    }
}

/// Identifies the exact runtime session, stream generation, and backend workspace `sessionId` that originated an async
/// workspace request so late S1 completions or errors (including timeout/offline/409) never overwrite S2 state.
public struct WorkspaceConnectionOrigin: Equatable, Sendable {
    public let sessionGeneration: Int
    public let streamGeneration: Int
    public let sessionId: String?

    public init(sessionGeneration: Int, streamGeneration: Int, sessionId: String?) {
        self.sessionGeneration = sessionGeneration
        self.streamGeneration = streamGeneration
        self.sessionId = sessionId
    }

    public func matches(
        sessionGeneration currentSessionGeneration: Int,
        streamGeneration currentStreamGeneration: Int,
        sessionID currentSessionID: String?
    ) -> Bool {
        guard sessionGeneration == currentSessionGeneration,
              streamGeneration == currentStreamGeneration else {
            return false
        }
        if let sessionId {
            return currentSessionID == sessionId
        }
        return true
    }
}

/// Tracks the last published and currently queued/in-flight phone-lookup capability state for the active workspace
/// session so rapid background/lock/inactive/Face ID unlock transitions never skip a needed `true` re-publish while
/// avoiding duplicate writes or duplicate background suspensions.
public struct WorkspaceCapabilityPublishState: Equatable, Sendable {
    public private(set) var lastPublishedLookupsAvailable: Bool?
    public private(set) var inFlightLookupsAvailable: Bool?

    public init() {}

    public func shouldPublish(available: Bool, force: Bool = false) -> Bool {
        if force { return true }
        if let inFlightLookupsAvailable {
            return inFlightLookupsAvailable != available
        }
        return lastPublishedLookupsAvailable != available
    }

    public mutating func recordQueued(available: Bool) {
        inFlightLookupsAvailable = available
    }

    public mutating func recordPublished(available: Bool) {
        lastPublishedLookupsAvailable = available
        if inFlightLookupsAvailable == available {
            inFlightLookupsAvailable = nil
        }
    }

    public mutating func recordFailedOrSkipped(available: Bool) {
        if inFlightLookupsAvailable == available {
            inFlightLookupsAvailable = nil
        }
    }

    public mutating func reset() {
        lastPublishedLookupsAvailable = nil
        inFlightLookupsAvailable = nil
    }
}

/// Coordinates tracked phone-command acknowledgements and independent per-cycle background suspension drains so
/// `/now/events` never closes before claimed, drained, or immediate-refusal acks settle, and rapid
/// `background -> foreground -> background` transitions never cancel older acks, deadlock earlier cycles on newer
/// acks, or end a newer cycle's task lease.
@MainActor
public final class WorkspaceBackgroundSuspensionCoordinator {
    @MainActor
    private struct TrackedAck {
        let sequence: UInt64
        let wait: Task<Void, Never>
        let cancel: @MainActor @Sendable () -> Void
    }

    @MainActor
    private final class SuspensionCycle {
        let token: UUID
        private let endLease: @Sendable () -> Void
        private var leaseEnded = false
        var frozenAckCutoff: UInt64?
        var suspensionTask: Task<Void, Never>?
        var timerTask: Task<Void, Never>?
        var drainTask: Task<Void, Never>?
        var finishWait: (() -> Void)?

        init(token: UUID, endLease: @escaping @Sendable () -> Void) {
            self.token = token
            self.endLease = endLease
        }

        func finishLeaseOnce() {
            guard !leaseEnded else { return }
            leaseEnded = true
            endLease()
        }

        func cancelWorkAndResumeWait() {
            timerTask?.cancel()
            timerTask = nil
            drainTask?.cancel()
            drainTask = nil
            suspensionTask?.cancel()
            suspensionTask = nil
            let finish = finishWait
            finishWait = nil
            finish?()
        }
    }

    private var ackSequence: UInt64 = 0
    private var inFlightAcks: [UUID: TrackedAck] = [:]
    private var cycles: [UUID: SuspensionCycle] = [:]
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
        ackSequence += 1
        let sequence = ackSequence
        let work = Task<Void, Never> { @MainActor [weak self] in
            defer { self?.inFlightAcks.removeValue(forKey: id) }
            await operation()
        }
        inFlightAcks[id] = TrackedAck(sequence: sequence, wait: work, cancel: { work.cancel() })
        return work
    }

    @discardableResult
    public func trackThrowingAcknowledgement(
        _ operation: @escaping @MainActor @Sendable () async throws -> Void
    ) -> Task<Void, any Error> {
        let id = UUID()
        ackSequence += 1
        let sequence = ackSequence
        let work = Task<Void, any Error> { @MainActor in
            try await operation()
        }
        let wait = Task<Void, Never> { @MainActor [weak self] in
            _ = try? await work.value
            self?.inFlightAcks.removeValue(forKey: id)
        }
        inFlightAcks[id] = TrackedAck(sequence: sequence, wait: wait, cancel: { work.cancel() })
        return work
    }

    /// Starts an independent background suspension cycle with its own token and lease.
    /// Freezes any superseded cycle's ack cutoff so it finishes only its own earlier work without capturing newer
    /// cycle acks, while this new current cycle still protects all outstanding earlier acks plus its own.
    @discardableResult
    public func beginSuspension(
        token: UUID = UUID(),
        endLease: @escaping @Sendable () -> Void,
        extraWork: (@MainActor @Sendable () async -> Void)? = nil,
        shouldCloseStream: @escaping @MainActor @Sendable () -> Bool,
        closeStream: @escaping @MainActor @Sendable () -> Void
    ) -> UUID {
        freezeCurrentCycleIfNeeded()
        currentSuspendToken = token
        let cycle = SuspensionCycle(token: token, endLease: endLease)
        cycles[token] = cycle
        cycle.suspensionTask = Task { @MainActor [weak self] in
            defer {
                if let self {
                    self.cycles.removeValue(forKey: token)
                    if self.currentSuspendToken == token {
                        self.currentSuspendToken = nil
                    }
                }
                cycle.finishLeaseOnce()
            }
            await self?.waitForDrain(cycle: cycle, extraWork: extraWork)
            guard !Task.isCancelled, let self, self.currentSuspendToken == token else { return }
            if shouldCloseStream() {
                closeStream()
            }
        }
        return token
    }

    /// Marks foreground return so any still-draining earlier background cycle finishes only its already-owned acks
    /// and ends its own lease without closing the foreground stream or capturing future cycles' acks.
    public func markForegroundResumed() {
        freezeCurrentCycleIfNeeded()
        currentSuspendToken = nil
    }

    /// Handles synchronous OS background-task expiration for one exact suspension cycle, cancelling that cycle's
    /// drain/timer/extraWork tasks without cancelling other cycles' pending acknowledgements.
    public func handleLeaseExpired(
        token: UUID,
        shouldCloseStream: () -> Bool,
        closeStream: () -> Void
    ) {
        let cycle = cycles.removeValue(forKey: token)
        let wasCurrent = currentSuspendToken == token
        if wasCurrent {
            currentSuspendToken = nil
        }
        cycle?.cancelWorkAndResumeWait()
        cycle?.finishLeaseOnce()
        if wasCurrent && shouldCloseStream() {
            closeStream()
        }
    }

    /// Cancels all tracked acknowledgements, cancels every cycle's drain/timer/extraWork tasks, and ends every active
    /// lease (session reset or runtime teardown only).
    public func cancelAll() {
        currentSuspendToken = nil
        let tracked = Array(inFlightAcks.values)
        inFlightAcks.removeAll()
        for item in tracked {
            item.cancel()
        }
        let activeCycles = Array(cycles.values)
        cycles.removeAll()
        for cycle in activeCycles {
            cycle.cancelWorkAndResumeWait()
            cycle.finishLeaseOnce()
        }
    }

    private func freezeCurrentCycleIfNeeded() {
        guard let existingToken = currentSuspendToken,
              let existingCycle = cycles[existingToken],
              existingCycle.frozenAckCutoff == nil else {
            return
        }
        existingCycle.frozenAckCutoff = ackSequence
    }

    private func pendingAcknowledgements(for cycle: SuspensionCycle, excluding awaited: Set<UUID>) -> [(UUID, TrackedAck)] {
        let isCurrent = currentSuspendToken == cycle.token
        let cutoff = cycle.frozenAckCutoff
        return inFlightAcks
            .filter { id, tracked in
                guard !awaited.contains(id) else { return false }
                if isCurrent {
                    return true
                }
                if let cutoff {
                    return tracked.sequence <= cutoff
                }
                return false
            }
            .sorted { $0.value.sequence < $1.value.sequence }
    }

    private func waitForDrain(
        cycle: SuspensionCycle,
        extraWork: (@MainActor @Sendable () async -> Void)?
    ) async {
        guard !Task.isCancelled else { return }
        guard extraWork != nil || !pendingAcknowledgements(for: cycle, excluding: []).isEmpty else { return }
        let sleep = self.sleep
        let drainTimeout = self.drainTimeout
        let once = ResumeOnce()
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            let finish: @Sendable () -> Void = {
                once.run { continuation.resume() }
            }
            cycle.finishWait = finish
            let drainTask = Task { @MainActor [weak self] in
                defer {
                    cycle.timerTask?.cancel()
                    cycle.timerTask = nil
                    cycle.drainTask = nil
                    cycle.finishWait = nil
                    finish()
                }
                if let extraWork {
                    guard !Task.isCancelled else { return }
                    await extraWork()
                }
                var awaited = Set<UUID>()
                while let self, !Task.isCancelled {
                    let pending = self.pendingAcknowledgements(for: cycle, excluding: awaited)
                    guard !pending.isEmpty else { break }
                    for (id, tracked) in pending {
                        guard !Task.isCancelled else { return }
                        awaited.insert(id)
                        await tracked.wait.value
                    }
                }
            }
            cycle.drainTask = drainTask
            cycle.timerTask = Task {
                try? await sleep(drainTimeout)
                guard !Task.isCancelled else { return }
                drainTask.cancel()
                finish()
            }
        }
        cycle.timerTask?.cancel()
        cycle.timerTask = nil
        cycle.drainTask?.cancel()
        cycle.drainTask = nil
        cycle.finishWait = nil
    }
}

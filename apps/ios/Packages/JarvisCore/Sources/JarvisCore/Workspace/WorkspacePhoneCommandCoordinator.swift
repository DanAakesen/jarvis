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

/// Tracks the last published and latest pending phone-lookup capability state for the active workspace session
/// by monotonic generation identity (independent of whether live availability flips before execution) so rapid
/// background/lock/inactive/Face ID unlock transitions never leave pending state stuck, never let an older task
/// clear newer work, and never skip a needed foreground restore or background downgrade.
public struct WorkspaceCapabilityPublishState: Equatable, Sendable {
    public struct PendingPublish: Equatable, Sendable {
        public let generation: UInt64
        public let intendedAvailable: Bool

        public init(generation: UInt64, intendedAvailable: Bool) {
            self.generation = generation
            self.intendedAvailable = intendedAvailable
        }
    }

    public private(set) var lastPublishedLookupsAvailable: Bool?
    public private(set) var pendingPublish: PendingPublish?
    private var nextGeneration: UInt64 = 0
    private var lastPublishedGeneration: UInt64 = 0

    public var inFlightLookupsAvailable: Bool? { pendingPublish?.intendedAvailable }

    public init() {}

    public func shouldPublish(available: Bool, force: Bool = false) -> Bool {
        if force { return true }
        if let pendingPublish {
            return pendingPublish.intendedAvailable != available
        }
        return lastPublishedLookupsAvailable != available
    }

    public func hasPendingPublish(available: Bool) -> Bool {
        pendingPublish?.intendedAvailable == available
    }

    @discardableResult
    public mutating func beginPublish(intendedAvailable: Bool) -> UInt64 {
        nextGeneration &+= 1
        let generation = nextGeneration
        pendingPublish = PendingPublish(generation: generation, intendedAvailable: intendedAvailable)
        return generation
    }

    public mutating func updateExecuting(generation: UInt64, actualAvailable: Bool) {
        guard pendingPublish?.generation == generation else { return }
        pendingPublish = PendingPublish(generation: generation, intendedAvailable: actualAvailable)
    }

    public mutating func recordPublished(generation: UInt64, actualAvailable: Bool) {
        if generation >= lastPublishedGeneration {
            lastPublishedGeneration = generation
            lastPublishedLookupsAvailable = actualAvailable
        }
        if pendingPublish?.generation == generation {
            pendingPublish = nil
        }
    }

    public mutating func recordEndedWithoutPublish(generation: UInt64, uncertainRemoteState: Bool = false) {
        if uncertainRemoteState && generation >= lastPublishedGeneration {
            lastPublishedLookupsAvailable = nil
        }
        if pendingPublish?.generation == generation {
            pendingPublish = nil
        }
    }

    public mutating func reset() {
        lastPublishedLookupsAvailable = nil
        pendingPublish = nil
        nextGeneration &+= 1
        lastPublishedGeneration = nextGeneration
    }
}

/// Serializes and coalesces workspace snapshot/capability registrations within one
/// `(sessionGeneration, streamGeneration, sessionId)` origin.
///
/// Tracks each queued publish by monotonic generation identity independently of value flips, clears pending state
/// cleanly on completion/failure/supersession/cancellation/reset without older tasks clearing newer work, and allows
/// background suspension to attach to and protect an existing same-origin pending downgrade under a bounded
/// background lease without issuing a duplicate POST.
@MainActor
public final class WorkspaceSnapshotPublishCoordinator {
    @MainActor
    private final class PublishEntry {
        let generation: UInt64
        let origin: WorkspaceConnectionOrigin
        var available: Bool
        var suppressStatusUpdates: Bool
        var task: Task<Void, Never>?

        init(generation: UInt64, origin: WorkspaceConnectionOrigin, available: Bool, suppressStatusUpdates: Bool) {
            self.generation = generation
            self.origin = origin
            self.available = available
            self.suppressStatusUpdates = suppressStatusUpdates
        }
    }

    private final class CancellableWaiter: @unchecked Sendable {
        private let lock = NSLock()
        private var continuation: CheckedContinuation<Void, Never>?
        private var finished = false

        func install(_ continuation: CheckedContinuation<Void, Never>) {
            let resumeNow: Bool = lock.withLock {
                if finished { return true }
                self.continuation = continuation
                return false
            }
            if resumeNow {
                continuation.resume()
            }
        }

        func resumeOnce() {
            let pending: CheckedContinuation<Void, Never>? = lock.withLock {
                guard !finished else { return nil }
                finished = true
                let current = continuation
                continuation = nil
                return current
            }
            pending?.resume()
        }
    }

    public private(set) var state = WorkspaceCapabilityPublishState()
    private var entries: [UInt64: PublishEntry] = [:]
    private var latestEntry: PublishEntry?

    public init() {}

    public func shouldPublish(available: Bool, force: Bool = false) -> Bool {
        state.shouldPublish(available: available, force: force)
    }

    public func hasPendingPublish(origin: WorkspaceConnectionOrigin, available: Bool) -> Bool {
        guard let latestEntry, latestEntry.origin == origin else { return false }
        return state.hasPendingPublish(available: available)
    }

    public func reset() {
        let active = Array(entries.values)
        entries.removeAll()
        latestEntry = nil
        state.reset()
        for entry in active {
            entry.task?.cancel()
        }
    }

    @discardableResult
    public func enqueue(
        origin: WorkspaceConnectionOrigin,
        force: Bool = false,
        intendedAvailable: Bool,
        suppressStatusUpdates: Bool = false,
        matchesOrigin: @escaping @MainActor @Sendable (WorkspaceConnectionOrigin) -> Bool,
        currentAvailable: @escaping @MainActor @Sendable () -> Bool,
        publish: @escaping @MainActor @Sendable (_ origin: WorkspaceConnectionOrigin, _ available: Bool) async throws -> Void,
        onSuccess: (@MainActor @Sendable (_ origin: WorkspaceConnectionOrigin) -> Void)? = nil,
        onError: (@MainActor @Sendable (_ origin: WorkspaceConnectionOrigin, _ error: any Error) -> Void)? = nil
    ) -> Task<Void, Never> {
        let generation = state.beginPublish(intendedAvailable: intendedAvailable)
        let entry = PublishEntry(
            generation: generation,
            origin: origin,
            available: intendedAvailable,
            suppressStatusUpdates: suppressStatusUpdates
        )
        let previousTask = latestEntry?.task
        entries[generation] = entry
        latestEntry = entry

        let task = Task<Void, Never> { @MainActor [weak self] in
            defer {
                if let self {
                    self.entries.removeValue(forKey: generation)
                    if self.latestEntry?.generation == generation {
                        self.latestEntry = nil
                    }
                }
            }
            if let previousTask {
                await Self.awaitTaskCancellably(previousTask)
            }
            guard let self else { return }
            guard !Task.isCancelled, self.entries[generation] != nil, matchesOrigin(origin) else {
                self.state.recordEndedWithoutPublish(generation: generation)
                return
            }
            if !force && self.latestEntry?.generation != generation {
                self.state.recordEndedWithoutPublish(generation: generation)
                return
            }
            let actualAvailable = currentAvailable()
            if !force && self.state.lastPublishedLookupsAvailable == actualAvailable {
                self.state.recordEndedWithoutPublish(generation: generation)
                return
            }
            entry.available = actualAvailable
            self.state.updateExecuting(generation: generation, actualAvailable: actualAvailable)
            do {
                try await publish(origin, actualAvailable)
                guard !Task.isCancelled, self.entries[generation] != nil, matchesOrigin(origin) else {
                    self.state.recordEndedWithoutPublish(
                        generation: generation,
                        uncertainRemoteState: self.entries[generation] != nil && matchesOrigin(origin)
                    )
                    return
                }
                self.state.recordPublished(generation: generation, actualAvailable: actualAvailable)
                if !entry.suppressStatusUpdates && self.latestEntry?.generation == generation {
                    onSuccess?(origin)
                }
            } catch {
                let stillCurrentOrigin = self.entries[generation] != nil && matchesOrigin(origin)
                self.state.recordEndedWithoutPublish(
                    generation: generation,
                    uncertainRemoteState: stillCurrentOrigin
                )
                guard !Task.isCancelled, stillCurrentOrigin else { return }
                if !entry.suppressStatusUpdates && self.latestEntry?.generation == generation {
                    onError?(origin, error)
                }
            }
        }
        entry.task = task
        return task
    }

    /// Returns bounded background `extraWork` that protects either an existing same-origin pending unavailable
    /// (`false`) publish (coalesced with zero duplicate POST and stale-status updates suppressed) or a fresh
    /// unavailable publish if none is pending and `false` is not yet published. Returns `nil` when `false` is
    /// already published and nothing newer is pending.
    public func prepareBackgroundDowngrade(
        origin: WorkspaceConnectionOrigin,
        matchesOrigin: @escaping @MainActor @Sendable (WorkspaceConnectionOrigin) -> Bool,
        currentAvailable: @escaping @MainActor @Sendable () -> Bool,
        publish: @escaping @MainActor @Sendable (_ origin: WorkspaceConnectionOrigin, _ available: Bool) async throws -> Void
    ) -> (@MainActor @Sendable () async -> Void)? {
        let entryToProtect: PublishEntry
        if let existing = latestEntry,
           existing.origin == origin,
           state.hasPendingPublish(available: false) {
            existing.suppressStatusUpdates = true
            entryToProtect = existing
        } else if state.shouldPublish(available: false) {
            _ = enqueue(
                origin: origin,
                force: false,
                intendedAvailable: false,
                suppressStatusUpdates: true,
                matchesOrigin: matchesOrigin,
                currentAvailable: currentAvailable,
                publish: publish
            )
            guard let created = latestEntry else { return nil }
            entryToProtect = created
        } else {
            return nil
        }

        let protectedGeneration = entryToProtect.generation
        let protectedTask = entryToProtect.task
        return { @MainActor [weak self] in
            guard let protectedTask else { return }
            await self?.awaitProtectedDowngrade(task: protectedTask, generation: protectedGeneration)
        }
    }

    private func awaitProtectedDowngrade(task: Task<Void, Never>, generation: UInt64) async {
        guard !Task.isCancelled else {
            cancelIfStillProtectedDowngrade(generation: generation)
            return
        }
        await Self.awaitTaskCancellably(task) { [weak self] in
            Task { @MainActor [weak self] in
                self?.cancelIfStillProtectedDowngrade(generation: generation)
            }
        }
    }

    private func cancelIfStillProtectedDowngrade(generation: UInt64) {
        guard let entry = entries[generation], !entry.available else {
            return
        }
        entry.task?.cancel()
    }

    private static func awaitTaskCancellably(
        _ task: Task<Void, Never>,
        onCancel: (@Sendable () -> Void)? = nil
    ) async {
        guard !Task.isCancelled else {
            onCancel?()
            return
        }
        let waiter = CancellableWaiter()
        let observer = Task { @MainActor in
            await task.value
            waiter.resumeOnce()
        }
        await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                waiter.install(continuation)
                if Task.isCancelled {
                    waiter.resumeOnce()
                }
            }
        } onCancel: {
            observer.cancel()
            waiter.resumeOnce()
            onCancel?()
        }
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
        if Task.isCancelled {
            if let extraWork {
                await extraWork()
            }
            return
        }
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

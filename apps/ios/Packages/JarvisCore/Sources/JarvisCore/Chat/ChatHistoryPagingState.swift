/// Tracks reply-notification open attempts across cold load and warm revision updates so only a genuinely finished
/// attempt for the current revision acknowledges the pending target in the app root.
public struct ChatReplyOpenTracker: Equatable, Sendable {
    public private(set) var handledRevision: Int
    public private(set) var reportedRevision: Int?

    public init(initialRevision: Int) {
        handledRevision = initialRevision
    }

    public mutating func beginWarmOpen(revision: Int, hasTarget: Bool) -> Bool {
        guard revision != handledRevision, hasTarget else { return false }
        handledRevision = revision
        return true
    }

    /// Allows an interrupted/cancelled warm open attempt to retry on the next active resume without resetting an
    /// already-acknowledged revision.
    public mutating func resetHandledRevisionForRetry(before revision: Int) {
        guard handledRevision == revision, reportedRevision != revision, revision > Int.min else { return }
        handledRevision = revision - 1
    }

    public mutating func acknowledgeIfCurrent(
        revision: Int,
        currentRevision: Int,
        hasTarget: Bool,
        completed: Bool
    ) -> Int? {
        guard completed,
              hasTarget,
              revision == currentRevision,
              revision == handledRevision,
              reportedRevision != revision else {
            return nil
        }
        reportedRevision = revision
        return revision
    }
}

public enum ChatWarmOpenKind: Equatable, Sendable {
    case reply(revision: Int)
    case proactive(revision: Int)
}

/// Distinguishes why a warm notification open attempt ended so only genuine suspension/cancellation
/// restores pending work for the next active resume, while missing-client/failure or supersession
/// (such as manual user Retry or session invalidation) never spins or overrides newer work.
public enum ChatWarmOpenOutcome: Equatable, Sendable {
    case completed
    case interrupted
    case unavailableOrFailed
    case supersededOrInvalidated
}

/// Identifies one exact claimed warm-open attempt across both reply and proactive kinds.
public struct ChatWarmOpenRequest: Equatable, Sendable {
    public let kind: ChatWarmOpenKind
    public let sequence: UInt64
    public let claimID: UInt64

    public init(kind: ChatWarmOpenKind, sequence: UInt64, claimID: UInt64) {
        self.kind = kind
        self.sequence = sequence
        self.claimID = claimID
    }
}

/// Coordinates warm reply and proactive notification opens across suspended/locked transitions and active resume.
/// Revisions arriving while suspended are retained without being consumed; once active and unlocked, the latest
/// revision across both kinds wins (including when reply and proactive share equal numeric revisions), stale
/// cross-kind restoration and acknowledgement are rejected in both directions, and a completed reply target is
/// acknowledged strictly once.
public struct ChatWarmOpenCoordinator: Equatable, Sendable {
    public let initialReplyRevision: Int
    public private(set) var replyTracker: ChatReplyOpenTracker
    public private(set) var handledProactiveRevision: Int
    public private(set) var pendingOpen: ChatWarmOpenKind?
    public private(set) var latestSequence: UInt64 = 0
    private var nextSequence: UInt64 = 0
    private var pendingSequence: UInt64?
    private var activeClaimID: UInt64 = 0
    private var lastObservedReplyRevision: Int
    private var lastObservedProactiveRevision: Int

    public init(initialReplyRevision: Int, initialProactiveRevision: Int) {
        self.initialReplyRevision = initialReplyRevision
        replyTracker = ChatReplyOpenTracker(initialRevision: initialReplyRevision)
        handledProactiveRevision = initialProactiveRevision
        lastObservedReplyRevision = initialReplyRevision
        lastObservedProactiveRevision = initialProactiveRevision
    }

    /// True while no newer warm reply/proactive notification or teardown has superseded the mount's
    /// initial cold-open sequence.
    public var isInitialColdOpenCurrent: Bool {
        latestSequence == 0 && pendingOpen == nil
    }

    @discardableResult
    public mutating func noteReplyRevision(_ revision: Int, hasTarget: Bool) -> Bool {
        guard revision != lastObservedReplyRevision else { return false }
        lastObservedReplyRevision = revision
        guard hasTarget else { return false }
        nextSequence &+= 1
        latestSequence = nextSequence
        pendingOpen = .reply(revision: revision)
        pendingSequence = latestSequence
        return true
    }

    @discardableResult
    public mutating func noteProactiveRevision(_ revision: Int) -> Bool {
        guard revision != lastObservedProactiveRevision else { return false }
        lastObservedProactiveRevision = revision
        nextSequence &+= 1
        latestSequence = nextSequence
        pendingOpen = .proactive(revision: revision)
        pendingSequence = latestSequence
        return true
    }

    public mutating func claimPendingRequest(
        isActiveSession: Bool,
        hasReplyTarget: Bool
    ) -> ChatWarmOpenRequest? {
        guard isActiveSession, let pending = pendingOpen, let sequence = pendingSequence else { return nil }
        switch pending {
        case .reply(let revision):
            guard hasReplyTarget else {
                pendingOpen = nil
                pendingSequence = nil
                return nil
            }
            guard replyTracker.beginWarmOpen(revision: revision, hasTarget: true) else {
                pendingOpen = nil
                pendingSequence = nil
                return nil
            }
            pendingOpen = nil
            pendingSequence = nil
            activeClaimID &+= 1
            return ChatWarmOpenRequest(kind: .reply(revision: revision), sequence: sequence, claimID: activeClaimID)
        case .proactive(let revision):
            guard revision != handledProactiveRevision else {
                pendingOpen = nil
                pendingSequence = nil
                return nil
            }
            handledProactiveRevision = revision
            pendingOpen = nil
            pendingSequence = nil
            activeClaimID &+= 1
            return ChatWarmOpenRequest(kind: .proactive(revision: revision), sequence: sequence, claimID: activeClaimID)
        }
    }

    /// Re-queues an interrupted warm open only when `outcome == .interrupted` and no newer cross-kind revision,
    /// teardown, or subsequent claim has superseded this exact request. Returns `true` if restored.
    @discardableResult
    public mutating func restoreIfInterrupted(
        _ request: ChatWarmOpenRequest,
        outcome: ChatWarmOpenOutcome
    ) -> Bool {
        guard outcome == .interrupted,
              pendingOpen == nil,
              request.sequence == latestSequence,
              request.claimID == activeClaimID else {
            return false
        }
        switch request.kind {
        case .reply(let revision):
            guard revision == lastObservedReplyRevision,
                  replyTracker.reportedRevision != revision else {
                return false
            }
            replyTracker.resetHandledRevisionForRetry(before: revision)
            pendingOpen = request.kind
            pendingSequence = request.sequence
            return true
        case .proactive(let revision):
            guard revision == lastObservedProactiveRevision, revision > Int.min else {
                return false
            }
            handledProactiveRevision = revision - 1
            pendingOpen = request.kind
            pendingSequence = request.sequence
            return true
        }
    }

    public mutating func acknowledgeReplyIfCurrent(
        request: ChatWarmOpenRequest,
        currentRevision: Int,
        hasTarget: Bool,
        completed: Bool
    ) -> Int? {
        guard case .reply(let revision) = request.kind,
              request.sequence == latestSequence,
              request.claimID == activeClaimID else {
            return nil
        }
        return replyTracker.acknowledgeIfCurrent(
            revision: revision,
            currentRevision: currentRevision,
            hasTarget: hasTarget,
            completed: completed
        )
    }

    /// Acknowledges an initial cold reply open only if no newer warm reply or proactive revision arrived
    /// (nor teardown occurred) since `initialSequence` was captured.
    public mutating func acknowledgeInitialReplyIfCurrent(
        revision: Int,
        initialSequence: UInt64,
        currentRevision: Int,
        hasTarget: Bool,
        completed: Bool
    ) -> Int? {
        guard initialSequence == latestSequence else { return nil }
        return replyTracker.acknowledgeIfCurrent(
            revision: revision,
            currentRevision: currentRevision,
            hasTarget: hasTarget,
            completed: completed
        )
    }

    public mutating func clearPending() {
        nextSequence &+= 1
        latestSequence = nextSequence
        pendingOpen = nil
        pendingSequence = nil
    }
}

/// Production `@MainActor` async orchestrator that serializes active-resume drains and warm notification opens
/// across rapid inactive/active transitions, delayed cancellation unwinds, manual Retry supersession, and
/// cross-kind replacements.
@MainActor
public final class ChatWarmOpenOrchestrator {
    @MainActor
    private final class ResumeResultBox {
        var shouldContinue = false
    }

    public private(set) var coordinator: ChatWarmOpenCoordinator
    private var activeRunTask: Task<Void, Never>?
    private var activeRunID: UInt64 = 0
    private var nextRunID: UInt64 = 0
    private var activeResumeRunID: UInt64?
    private var activeRequestTask: Task<ChatWarmOpenOutcome, Never>?
    private var activeRequestID: UInt64 = 0
    private var nextRequestID: UInt64 = 0
    private var activeRequestSequence: UInt64?

    public init(initialReplyRevision: Int, initialProactiveRevision: Int) {
        coordinator = ChatWarmOpenCoordinator(
            initialReplyRevision: initialReplyRevision,
            initialProactiveRevision: initialProactiveRevision
        )
    }

    public var isRunningActiveResume: Bool { activeResumeRunID != nil }
    public var hasInFlightRun: Bool { activeRunTask != nil }

    @discardableResult
    public func noteReplyRevision(_ revision: Int, hasTarget: Bool) -> Bool {
        guard coordinator.noteReplyRevision(revision, hasTarget: hasTarget) else {
            return false
        }
        cancelSupersededInFlightRequestIfNeeded()
        return true
    }

    @discardableResult
    public func noteProactiveRevision(_ revision: Int) -> Bool {
        guard coordinator.noteProactiveRevision(revision) else {
            return false
        }
        cancelSupersededInFlightRequestIfNeeded()
        return true
    }

    public func acknowledgeInitialReplyIfCurrent(
        revision: Int,
        initialSequence: UInt64,
        currentRevision: Int,
        hasTarget: Bool,
        completed: Bool
    ) -> Int? {
        coordinator.acknowledgeInitialReplyIfCurrent(
            revision: revision,
            initialSequence: initialSequence,
            currentRevision: currentRevision,
            hasTarget: hasTarget,
            completed: completed
        )
    }

    /// Acknowledges this mount's initial cold reply open strictly once when it is still the active,
    /// unsuperseded initial sequence (no newer warm reply/proactive revision or teardown), the session
    /// is valid, and the current target prop still matches the initial cold reply revision.
    @discardableResult
    public func acknowledgeColdReplyIfCurrent(
        isSessionInvalidated: @MainActor () -> Bool,
        hasReplyTarget: @MainActor () -> Bool,
        currentReplyRevision: @MainActor () -> Int,
        onReplyAcknowledged: @MainActor (Int) -> Void
    ) -> Int? {
        guard !isSessionInvalidated(),
              let acknowledged = coordinator.acknowledgeInitialReplyIfCurrent(
                  revision: coordinator.initialReplyRevision,
                  initialSequence: 0,
                  currentRevision: currentReplyRevision(),
                  hasTarget: hasReplyTarget(),
                  completed: true
              ) else {
            return nil
        }
        onReplyAcknowledged(acknowledged)
        return acknowledged
    }

    /// Coordinates one cold primary load (including an optional initial cold reply target) through the
    /// orchestrator's cross-kind sequence and single-acknowledgement tracker.
    ///
    /// - If a newer warm reply or proactive revision already arrived before this cold load starts
    ///   (for example while inactive after an earlier pre-application interruption), the stale initial
    ///   cold target is cleared via `clearInitialReplyTarget` so it can never load or falsely acknowledge
    ///   the newer revision.
    /// - When the initial cold reply target's history page and focus (or definitive missing state) are
    ///   validly applied (`onReplyTargetApplied`), the orchestrator acknowledges that exact initial
    ///   revision strictly once immediately — before post-load reattach/activity awaits — so an
    ///   interruption during those post-load awaits never leaves `ContentView.openingReplyTarget` stale.
    /// - If interrupted before `onReplyTargetApplied` runs (or on failure, stale generation, supersession,
    ///   or session invalidation), nothing is acknowledged so a pre-application interruption retries cleanly
    ///   on the next active resume.
    @discardableResult
    public func runColdPrimaryLoad(
        isSessionInvalidated: @escaping @MainActor @Sendable () -> Bool,
        hasReplyTarget: @escaping @MainActor @Sendable () -> Bool,
        currentReplyRevision: @escaping @MainActor @Sendable () -> Int,
        clearInitialReplyTarget: @escaping @MainActor @Sendable () -> Void,
        loadPrimary: @escaping @MainActor @Sendable (_ onReplyTargetApplied: @escaping @MainActor @Sendable () -> Void) async -> ChatWarmOpenOutcome,
        onReplyAcknowledged: @escaping @MainActor @Sendable (Int) -> Void
    ) async -> ChatWarmOpenOutcome {
        let initialColdCurrent = coordinator.isInitialColdOpenCurrent
        let hasInitialTarget = initialColdCurrent
            && hasReplyTarget()
            && currentReplyRevision() == coordinator.initialReplyRevision
        if !initialColdCurrent {
            clearInitialReplyTarget()
        }
        return await loadPrimary { [weak self] in
            guard let self, hasInitialTarget else { return }
            _ = self.acknowledgeColdReplyIfCurrent(
                isSessionInvalidated: isSessionInvalidated,
                hasReplyTarget: hasReplyTarget,
                currentReplyRevision: currentReplyRevision,
                onReplyAcknowledged: onReplyAcknowledged
            )
        }
    }

    /// Cancels in-flight warm-open work when the scene becomes inactive or backgrounded while retaining
    /// `activeRunTask` until the cancelled task finishes unwinding so a rapid inactive -> active transition
    /// always awaits its full unwind before resuming or draining again.
    public func cancelForInactivity() {
        activeRequestTask?.cancel()
        activeRunTask?.cancel()
    }

    /// Clears pending warm opens, advances the cross-kind sequence so unwinding tasks cannot restore or
    /// acknowledge stale work, and cancels in-flight work while still preserving serialization until unwind finishes.
    public func teardown() {
        coordinator.clearPending()
        activeRequestTask?.cancel()
        activeRunTask?.cancel()
    }

    /// Serializes an active-session resume (initial load or resume-from-suspension) followed by draining any
    /// retained warm opens. Always awaits any prior unwinding warm-open or active-resume run first.
    @discardableResult
    public func runActiveResume(
        isActiveSession: @escaping @MainActor @Sendable () -> Bool,
        isObservationSuspended: @escaping @MainActor @Sendable () -> Bool,
        isSessionInvalidated: @escaping @MainActor @Sendable () -> Bool,
        hasReplyTarget: @escaping @MainActor @Sendable () -> Bool,
        currentReplyRevision: @escaping @MainActor @Sendable () -> Int,
        beforeDrain: @escaping @MainActor @Sendable () async -> Bool,
        perform: @escaping @MainActor @Sendable (ChatWarmOpenKind) async -> ChatWarmOpenOutcome,
        onReplyAcknowledged: @escaping @MainActor @Sendable (Int) -> Void
    ) async -> Bool {
        guard isActiveSession() else { return false }
        let previous = activeRunTask
        activeRequestTask?.cancel()
        previous?.cancel()
        nextRunID &+= 1
        let runID = nextRunID
        let resultBox = ResumeResultBox()

        let task = Task<Void, Never> { @MainActor [weak self] in
            await previous?.value
            defer {
                if let self {
                    if self.activeResumeRunID == runID {
                        self.activeResumeRunID = nil
                    }
                    if self.activeRunID == runID {
                        self.activeRunTask = nil
                    }
                }
            }
            guard let self, !Task.isCancelled, isActiveSession() else { return }
            let shouldDrain = await beforeDrain()
            guard shouldDrain,
                  !Task.isCancelled,
                  isActiveSession(),
                  !isObservationSuspended() else {
                return
            }
            await self.drainLoop(
                isActiveSession: isActiveSession,
                isObservationSuspended: isObservationSuspended,
                isSessionInvalidated: isSessionInvalidated,
                hasReplyTarget: hasReplyTarget,
                currentReplyRevision: currentReplyRevision,
                perform: perform,
                onReplyAcknowledged: onReplyAcknowledged
            )
            resultBox.shouldContinue = !Task.isCancelled && isActiveSession() && !isObservationSuspended()
        }
        activeRunID = runID
        activeResumeRunID = runID
        activeRunTask = task

        await withTaskCancellationHandler {
            await task.value
        } onCancel: {
            task.cancel()
        }
        return resultBox.shouldContinue
    }

    /// Schedules a serialized warm-open drain while Chat is already loaded, active, and not in active resume.
    @discardableResult
    public func scheduleWarmOpenIfReady(
        hasLoaded: Bool,
        isActiveSession: @escaping @MainActor @Sendable () -> Bool,
        isObservationSuspended: @escaping @MainActor @Sendable () -> Bool,
        isSessionInvalidated: @escaping @MainActor @Sendable () -> Bool,
        hasReplyTarget: @escaping @MainActor @Sendable () -> Bool,
        currentReplyRevision: @escaping @MainActor @Sendable () -> Int,
        perform: @escaping @MainActor @Sendable (ChatWarmOpenKind) async -> ChatWarmOpenOutcome,
        onReplyAcknowledged: @escaping @MainActor @Sendable (Int) -> Void
    ) -> Task<Void, Never>? {
        guard hasLoaded,
              isActiveSession(),
              !isObservationSuspended(),
              !isRunningActiveResume,
              coordinator.pendingOpen != nil else {
            return nil
        }
        let previous = activeRunTask
        cancelSupersededInFlightRequestIfNeeded()
        previous?.cancel()
        nextRunID &+= 1
        let runID = nextRunID

        let task = Task<Void, Never> { @MainActor [weak self] in
            await previous?.value
            defer {
                if let self, self.activeRunID == runID {
                    self.activeRunTask = nil
                }
            }
            guard let self,
                  !Task.isCancelled,
                  isActiveSession(),
                  !isObservationSuspended(),
                  !self.isRunningActiveResume else {
                return
            }
            await self.drainLoop(
                isActiveSession: isActiveSession,
                isObservationSuspended: isObservationSuspended,
                isSessionInvalidated: isSessionInvalidated,
                hasReplyTarget: hasReplyTarget,
                currentReplyRevision: currentReplyRevision,
                perform: perform,
                onReplyAcknowledged: onReplyAcknowledged
            )
        }
        activeRunID = runID
        activeRunTask = task
        return task
    }

    private func cancelSupersededInFlightRequestIfNeeded() {
        if let sequence = activeRequestSequence, sequence != coordinator.latestSequence {
            activeRequestTask?.cancel()
        }
    }

    private func drainLoop(
        isActiveSession: @escaping @MainActor @Sendable () -> Bool,
        isObservationSuspended: @escaping @MainActor @Sendable () -> Bool,
        isSessionInvalidated: @escaping @MainActor @Sendable () -> Bool,
        hasReplyTarget: @escaping @MainActor @Sendable () -> Bool,
        currentReplyRevision: @escaping @MainActor @Sendable () -> Int,
        perform: @escaping @MainActor @Sendable (ChatWarmOpenKind) async -> ChatWarmOpenOutcome,
        onReplyAcknowledged: @escaping @MainActor @Sendable (Int) -> Void
    ) async {
        while !Task.isCancelled,
              isActiveSession(),
              !isObservationSuspended(),
              let request = coordinator.claimPendingRequest(
                  isActiveSession: isActiveSession(),
                  hasReplyTarget: hasReplyTarget()
              ) {
            nextRequestID &+= 1
            let requestID = nextRequestID
            let requestTask = Task<ChatWarmOpenOutcome, Never> { @MainActor in
                await perform(request.kind)
            }
            activeRequestID = requestID
            activeRequestSequence = request.sequence
            activeRequestTask = requestTask

            let outcome = await withTaskCancellationHandler {
                await requestTask.value
            } onCancel: {
                requestTask.cancel()
            }

            if activeRequestID == requestID {
                activeRequestTask = nil
                activeRequestSequence = nil
            }

            switch outcome {
            case .completed:
                if case .reply = request.kind,
                   !isSessionInvalidated(),
                   let acknowledged = coordinator.acknowledgeReplyIfCurrent(
                       request: request,
                       currentRevision: currentReplyRevision(),
                       hasTarget: hasReplyTarget(),
                       completed: true
                   ) {
                    onReplyAcknowledged(acknowledged)
                }
            case .interrupted:
                if !isSessionInvalidated() {
                    let restored = coordinator.restoreIfInterrupted(request, outcome: .interrupted)
                    if restored {
                        // Never reclaim an interrupted request immediately in the same drain pass;
                        // wait for the next active resume or superseding revision.
                        return
                    }
                }
            case .unavailableOrFailed, .supersededOrInvalidated:
                // Never restore or immediately reclaim unavailable, failed, or superseded opens.
                break
            }
        }
    }
}

public enum ChatHistoryPagingError: Error, Equatable, Sendable {
    case repeatedCursor
}

public enum ChatReplyTargetResolution: Equatable, Sendable {
    case found
    case missing
    case superseded
}

/// Coordinates exclusive primary history loads (`load`, `retryHistory`, `openReplyTarget`, `openProactiveContext`)
/// against incremental older-page loads (`loadOlder`) and passive latest-page refreshes (`refreshHistory`).
/// Prevents warm reply-target loads (where `isLoading` stays `false` because rows are already visible) from
/// overlapping with `loadOlder` under a shared generation and letting a late older page rewind `nextCursor`
/// or emit a stale `prependAnchor`.
public struct ChatHistoryLoadCoordinator: Equatable, Sendable {
    public struct OlderLoadToken: Equatable, Sendable {
        public let generation: Int
        public let requestID: Int

        public init(generation: Int, requestID: Int) {
            self.generation = generation
            self.requestID = requestID
        }
    }

    public struct PrimaryLoadCleanup: Equatable, Sendable {
        public let clearLoading: Bool
        public let allowInitialLoadRetry: Bool
        public let markReadyForHandoff: Bool

        public init(
            clearLoading: Bool,
            allowInitialLoadRetry: Bool,
            markReadyForHandoff: Bool = false
        ) {
            self.clearLoading = clearLoading
            self.allowInitialLoadRetry = allowInitialLoadRetry
            self.markReadyForHandoff = markReadyForHandoff
        }
    }

    public private(set) var generation = 0
    public private(set) var activePrimaryGeneration: Int?
    public private(set) var activeOlderLoad: OlderLoadToken?
    private var nextOlderRequestID = 0

    public init() {}

    public var isPrimaryLoadActive: Bool {
        activePrimaryGeneration != nil
    }

    public var isLoadingOlder: Bool {
        activeOlderLoad != nil
    }

    @discardableResult
    public mutating func beginPrimaryLoad() -> Int {
        generation += 1
        activePrimaryGeneration = generation
        activeOlderLoad = nil
        return generation
    }

    public mutating func endPrimaryLoad(_ generation: Int) {
        if activePrimaryGeneration == generation {
            activePrimaryGeneration = nil
        }
    }

    public mutating func invalidate() {
        generation += 1
        activePrimaryGeneration = nil
        activeOlderLoad = nil
    }

    /// Completes or cancels a primary history load without letting a superseded load clear a newer load's busy state.
    /// When a load cancels before applying either history or an error on the current generation, `allowInitialLoadRetry`
    /// permits retry while `markReadyForHandoff` stays `false` so handoff sends wait for a completed, active load.
    /// Even after history applies (`completed == true`), `markReadyForHandoff` stays `false` unless post-load
    /// recovery has settled (`recoverySettled == true`), the task is uncancelled (`!taskCancelled`), and no
    /// post-load resume recovery remains pending (`!needsPostLoadResumeRecovery`).
    public mutating func finishPrimaryLoad(
        _ generation: Int,
        completed: Bool,
        isObservationSuspended: Bool = false,
        hasActiveSharedPreAckSubmission: Bool = false,
        isSessionValid: Bool = true,
        recoverySettled: Bool = true,
        taskCancelled: Bool = false,
        needsPostLoadResumeRecovery: Bool = false
    ) -> PrimaryLoadCleanup {
        endPrimaryLoad(generation)
        guard isCurrentGeneration(generation) else {
            return PrimaryLoadCleanup(
                clearLoading: false,
                allowInitialLoadRetry: false,
                markReadyForHandoff: false
            )
        }
        return PrimaryLoadCleanup(
            clearLoading: true,
            allowInitialLoadRetry: isSessionValid && !completed,
            markReadyForHandoff: isSessionValid
                && completed
                && recoverySettled
                && !taskCancelled
                && !isObservationSuspended
                && !hasActiveSharedPreAckSubmission
                && !needsPostLoadResumeRecovery
        )
    }

    public func canContinuePrimaryLoad(
        _ generation: Int,
        taskCancelled: Bool,
        isObservationSuspended: Bool,
        isSessionValid: Bool = true
    ) -> Bool {
        !taskCancelled && isSessionValid && !isObservationSuspended && isCurrentGeneration(generation)
    }

    public func isCurrentGeneration(_ generation: Int) -> Bool {
        self.generation == generation
    }

    public mutating func beginOlderLoad(cursor: String?) -> OlderLoadToken? {
        guard cursor != nil, activePrimaryGeneration == nil, activeOlderLoad == nil else {
            return nil
        }
        nextOlderRequestID += 1
        let token = OlderLoadToken(generation: generation, requestID: nextOlderRequestID)
        activeOlderLoad = token
        return token
    }

    public func canApplyOlderLoad(_ token: OlderLoadToken) -> Bool {
        activePrimaryGeneration == nil
            && generation == token.generation
            && activeOlderLoad == token
    }

    public mutating func endOlderLoad(_ token: OlderLoadToken) {
        if activeOlderLoad == token {
            activeOlderLoad = nil
        }
    }

    public func beginPassiveRefreshGeneration() -> Int? {
        guard activePrimaryGeneration == nil else { return nil }
        return generation
    }

    public func canApplyPassiveRefresh(generation: Int) -> Bool {
        activePrimaryGeneration == nil && self.generation == generation
    }

    /// Invalidates incompatible pre-gap `loadOlder` requests when a passive refresh replaces the transcript across a
    /// non-overlapping gap. Leaves normal overlapping refreshes and their in-flight `loadOlder` requests untouched.
    /// Returns `true` when an active older load was invalidated and should be cancelled by the caller.
    @discardableResult
    public mutating func invalidateOlderLoadForReplacement(generation: Int) -> Bool {
        guard canApplyPassiveRefresh(generation: generation) else { return false }
        let hadOlderLoad = activeOlderLoad != nil
        self.generation += 1
        activeOlderLoad = nil
        return hadOlderLoad
    }
}

public struct ChatHistoryPagingState: Equatable, Sendable {
    public private(set) var nextCursor: String?
    public var hasOlderMessages: Bool { nextCursor != nil }
    private var didLoadOlderPage = false
    private var hasLoadedHistory = false
    /// The newest message History has shown in the transcript's unbroken run.
    private var newestPagedID: Int64?

    public init() {}

    /// The rows a latest page must reach to join the screen without a hole. A reply stream also adds rows, which prove
    /// nothing about those before them, so this is the newest row History has shown, or the oldest on screen before
    /// History has shown any.
    public func joinIDs(shown: [String]) -> [String] {
        guard let oldest = shown.compactMap(Int64.init).min() else { return [] }
        return [String(newestPagedID ?? oldest)]
    }

    public mutating func replaceHistory(nextCursor: String?, pageIDs: [String] = []) {
        newestPagedID = pageIDs.compactMap(Int64.init).max()
        self.nextCursor = nextCursor
        didLoadOlderPage = false
        hasLoadedHistory = true
    }

    public mutating func appendOlderPage(nextCursor: String?) {
        self.nextCursor = nextCursor
        didLoadOlderPage = true
        hasLoadedHistory = true
    }

    /// `pageIDs` are the rows of a latest page that joined the screen; a page that did not reach it names none.
    public mutating func refreshLatestPage(nextCursor: String?, pageIDs: [String] = []) {
        if let newest = pageIDs.compactMap(Int64.init).max() {
            newestPagedID = max(newest, newestPagedID ?? newest)
        }
        guard hasLoadedHistory else {
            self.nextCursor = nextCursor
            hasLoadedHistory = true
            return
        }
        guard let currentCursor = self.nextCursor else { return }
        guard let incomingCursor = nextCursor else {
            self.nextCursor = nil
            return
        }
        if let currentID = Int64(currentCursor),
           let incomingID = Int64(incomingCursor),
           incomingID < currentID {
            self.nextCursor = incomingCursor
        }
    }

    /// Returns whether a freshly fetched latest unified page connects contiguously to already-loaded server rows.
    /// When it does not (cold start or an unbridged long gap), callers replace the transcript with the fresh page
    /// instead of stitching an invisible hole into the middle of the timeline.
    public static func latestPageOverlaps(
        incomingIDs: [String],
        incomingNextCursor: String?,
        existingServerIDs: [String]
    ) -> Bool {
        guard !existingServerIDs.isEmpty else { return false }
        if incomingNextCursor == nil { return true }
        guard !incomingIDs.isEmpty else { return false }
        let existingSet = Set(existingServerIDs)
        if incomingIDs.contains(where: { existingSet.contains($0) }) {
            return true
        }
        if let oldestIncoming = incomingIDs.compactMap(Int64.init).min(),
           let newestExisting = existingServerIDs.compactMap(Int64.init).max() {
            return oldestIncoming <= newestExisting
        }
        return false
    }

    /// Three new replies of the largest size, each with its request, so a longer gap stays a long gap.
    private static let maximumCatchUpReads = 6

    /// The service cuts a History page by size (#2913), so the latest one can hold only the newest large reply and not
    /// reach the rows already shown. Reads on by its cursor until it does and returns them as one page. A full page,
    /// or a gap longer than these reads, returns the latest page unchanged: a long gap, as before.
    @MainActor
    public static func joiningShownRows(
        _ latest: ChatHistoryPage,
        pageLimit: Int = 50,
        existingServerIDs: [String],
        readOlder: @MainActor (_ before: String) async throws -> ChatHistoryPage
    ) async throws -> ChatHistoryPage {
        func reachesShownRows(_ page: ChatHistoryPage) -> Bool {
            latestPageOverlaps(
                incomingIDs: page.messages.map(\.id), incomingNextCursor: page.nextCursor,
                existingServerIDs: existingServerIDs
            )
        }
        var joined = latest
        var reads = 0
        while !existingServerIDs.isEmpty, !reachesShownRows(joined), joined.messages.count < pageLimit,
              reads < maximumCatchUpReads, let cursor = joined.nextCursor {
            let older = try await readOlder(cursor)
            joined = ChatHistoryPage(messages: older.messages + joined.messages, nextCursor: older.nextCursor)
            reads += 1
        }
        return reachesShownRows(joined) ? joined : latest
    }

    /// Unified history pages walk descending by numeric message ID; once a page reaches smaller IDs without
    /// containing the target, no older page can contain it.
    public static func hasPassedTarget(targetMessageID: String, pageMessageIDs: [String]) -> Bool {
        guard let targetNumber = Int64(targetMessageID),
              let oldestPageNumber = pageMessageIDs.compactMap(Int64.init).min() else {
            return false
        }
        return oldestPageNumber < targetNumber
    }

    /// Loads a reply notification target against the unified multi-session timeline so tapping a push never isolates
    /// Chat to one session or drops earlier paging continuity.
    /// `applyPage` returns `false` when a newer load has superseded this request so stale pages stop immediately.
    @MainActor
    public static func loadReplyTarget(
        targetMessageID: String,
        existingServerIDs: [String],
        initialPaging: ChatHistoryPagingState,
        pageLimit: Int = 100,
        maxPages: Int = 100,
        fetchPage: @MainActor (_ limit: Int, _ before: String?) async throws -> ChatHistoryPage,
        applyPage: @MainActor (_ page: ChatHistoryPage, _ replacing: Bool, _ older: Bool, _ paging: ChatHistoryPagingState) -> Bool
    ) async throws -> ChatReplyTargetResolution {
        var paging = initialPaging
        let joinIDs = paging.joinIDs(shown: existingServerIDs)
        let firstPage = try await joiningShownRows(
            try await fetchPage(pageLimit, nil), pageLimit: pageLimit, existingServerIDs: joinIDs,
            readOlder: { try await fetchPage(pageLimit, $0) }
        )
        let firstIDs = firstPage.messages.map(\.id)
        let overlaps = latestPageOverlaps(
            incomingIDs: firstIDs,
            incomingNextCursor: firstPage.nextCursor,
            existingServerIDs: joinIDs
        )
        if overlaps {
            paging.refreshLatestPage(nextCursor: firstPage.nextCursor, pageIDs: firstIDs)
            guard applyPage(firstPage, false, false, paging) else { return .superseded }
            if firstIDs.contains(targetMessageID) || existingServerIDs.contains(targetMessageID) {
                return .found
            }
        } else {
            paging.replaceHistory(nextCursor: firstPage.nextCursor, pageIDs: firstIDs)
            guard applyPage(firstPage, true, false, paging) else { return .superseded }
            if firstIDs.contains(targetMessageID) {
                return .found
            }
        }

        let loadedIDs = overlaps ? (existingServerIDs + firstIDs) : firstIDs
        if hasPassedTarget(targetMessageID: targetMessageID, pageMessageIDs: loadedIDs) {
            return .missing
        }

        var pages = 1
        var seenCursors = Set<String>()
        while pages < maxPages, let cursor = paging.nextCursor {
            guard seenCursors.insert(cursor).inserted else {
                throw ChatHistoryPagingError.repeatedCursor
            }
            let page = try await fetchPage(pageLimit, cursor)
            paging.appendOlderPage(nextCursor: page.nextCursor)
            guard applyPage(page, false, true, paging) else { return .superseded }
            pages += 1
            let pageIDs = page.messages.map(\.id)
            if pageIDs.contains(targetMessageID) {
                return .found
            }
            if hasPassedTarget(targetMessageID: targetMessageID, pageMessageIDs: pageIDs) {
                return .missing
            }
        }
        return .missing
    }
}

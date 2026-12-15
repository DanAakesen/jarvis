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

/// Coordinates warm reply and proactive notification opens across suspended/locked transitions and active resume.
/// Revisions arriving while suspended are retained without being consumed; once active and unlocked, the latest
/// revision wins, runs serialized after resume without competing loads, and acknowledges a completed reply target once.
public struct ChatWarmOpenCoordinator: Equatable, Sendable {
    public private(set) var replyTracker: ChatReplyOpenTracker
    public private(set) var handledProactiveRevision: Int
    public private(set) var pendingOpen: ChatWarmOpenKind?
    private var lastObservedReplyRevision: Int
    private var lastObservedProactiveRevision: Int

    public init(initialReplyRevision: Int, initialProactiveRevision: Int) {
        replyTracker = ChatReplyOpenTracker(initialRevision: initialReplyRevision)
        handledProactiveRevision = initialProactiveRevision
        lastObservedReplyRevision = initialReplyRevision
        lastObservedProactiveRevision = initialProactiveRevision
    }

    @discardableResult
    public mutating func noteReplyRevision(_ revision: Int, hasTarget: Bool) -> Bool {
        guard revision != lastObservedReplyRevision else { return false }
        lastObservedReplyRevision = revision
        guard hasTarget else { return false }
        pendingOpen = .reply(revision: revision)
        return true
    }

    @discardableResult
    public mutating func noteProactiveRevision(_ revision: Int) -> Bool {
        guard revision != lastObservedProactiveRevision else { return false }
        lastObservedProactiveRevision = revision
        pendingOpen = .proactive(revision: revision)
        return true
    }

    public mutating func claimPendingOpen(
        isActiveSession: Bool,
        hasReplyTarget: Bool
    ) -> ChatWarmOpenKind? {
        guard isActiveSession, let pending = pendingOpen else { return nil }
        switch pending {
        case .reply(let revision):
            guard hasReplyTarget else {
                pendingOpen = nil
                return nil
            }
            guard replyTracker.beginWarmOpen(revision: revision, hasTarget: true) else {
                pendingOpen = nil
                return nil
            }
            pendingOpen = nil
            return .reply(revision: revision)
        case .proactive(let revision):
            guard revision != handledProactiveRevision else {
                pendingOpen = nil
                return nil
            }
            handledProactiveRevision = revision
            pendingOpen = nil
            return .proactive(revision: revision)
        }
    }

    /// Re-queues an interrupted warm open when no newer revision has arrived so the next active resume completes it.
    public mutating func restoreIfInterrupted(_ open: ChatWarmOpenKind, completed: Bool) {
        guard !completed, pendingOpen == nil else { return }
        switch open {
        case .reply(let revision):
            guard revision == lastObservedReplyRevision,
                  replyTracker.reportedRevision != revision else { return }
            replyTracker.resetHandledRevisionForRetry(before: revision)
            pendingOpen = open
        case .proactive(let revision):
            guard revision == lastObservedProactiveRevision, revision > Int.min else { return }
            handledProactiveRevision = revision - 1
            pendingOpen = open
        }
    }

    public mutating func acknowledgeReplyIfCurrent(
        revision: Int,
        currentRevision: Int,
        hasTarget: Bool,
        completed: Bool
    ) -> Int? {
        replyTracker.acknowledgeIfCurrent(
            revision: revision,
            currentRevision: currentRevision,
            hasTarget: hasTarget,
            completed: completed
        )
    }

    public mutating func clearPending() {
        pendingOpen = nil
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
    public mutating func finishPrimaryLoad(
        _ generation: Int,
        completed: Bool,
        isObservationSuspended: Bool = false,
        hasActiveSharedPreAckSubmission: Bool = false,
        isSessionValid: Bool = true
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
            markReadyForHandoff: isSessionValid && completed && !isObservationSuspended && !hasActiveSharedPreAckSubmission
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

    public init() {}

    public mutating func replaceHistory(nextCursor: String?) {
        self.nextCursor = nextCursor
        didLoadOlderPage = false
        hasLoadedHistory = true
    }

    public mutating func appendOlderPage(nextCursor: String?) {
        self.nextCursor = nextCursor
        didLoadOlderPage = true
        hasLoadedHistory = true
    }

    public mutating func refreshLatestPage(nextCursor: String?) {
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
        let firstPage = try await fetchPage(pageLimit, nil)
        let firstIDs = firstPage.messages.map(\.id)
        let overlaps = latestPageOverlaps(
            incomingIDs: firstIDs,
            incomingNextCursor: firstPage.nextCursor,
            existingServerIDs: existingServerIDs
        )
        if overlaps {
            paging.refreshLatestPage(nextCursor: firstPage.nextCursor)
            guard applyPage(firstPage, false, false, paging) else { return .superseded }
            if firstIDs.contains(targetMessageID) || existingServerIDs.contains(targetMessageID) {
                return .found
            }
        } else {
            paging.replaceHistory(nextCursor: firstPage.nextCursor)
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

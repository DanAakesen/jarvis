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

    /// Completes or cancels a primary history load without letting a superseded load clear a newer load's busy state.
    /// When a load cancels before applying either history or an error on the current generation, `allowInitialLoadRetry`
    /// permits retry while `markReadyForHandoff` stays `false` so handoff sends wait for a completed, active load.
    public mutating func finishPrimaryLoad(
        _ generation: Int,
        completed: Bool,
        isObservationSuspended: Bool = false,
        hasActiveSharedPreAckSubmission: Bool = false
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
            allowInitialLoadRetry: !completed,
            markReadyForHandoff: completed && !isObservationSuspended && !hasActiveSharedPreAckSubmission
        )
    }

    public func canContinuePrimaryLoad(
        _ generation: Int,
        taskCancelled: Bool,
        isObservationSuspended: Bool
    ) -> Bool {
        !taskCancelled && !isObservationSuspended && isCurrentGeneration(generation)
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

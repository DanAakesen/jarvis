import Foundation

/// Coordinates chat turn submission, server acknowledgement handoff, local observation suspension/reattachment,
/// stale-turn exclusion, and history fallback without ever cancelling a server turn on backgrounding or resending
/// an already-dispatched request.
public struct ChatTurnObservationCoordinator: Equatable, Sendable {
    public struct ObservationToken: Equatable, Sendable {
        public let generation: Int
        public let isReattach: Bool

        public init(generation: Int, isReattach: Bool) {
            self.generation = generation
            self.isReattach = isReattach
        }
    }

    public enum SuspendAction: Equatable, Sendable {
        case none
        /// An acknowledged turn is running: cancel local SSE observation while keeping the turn remembered for reattach.
        case cancelLocalObservation(ActiveChatTurn)
        /// A submission has started but has not yet received `event: user`: do not cancel the request yet; let the
        /// brief handoff complete until server acknowledgement arrives, then detach immediately.
        case waitForServerAcknowledgement
    }

    public enum UserAcknowledgementAction: Equatable, Sendable {
        case ignore
        case continueObserving(ActiveChatTurn)
        /// Observation was already suspended while awaiting `event: user`: remember the turn, end the brief handoff
        /// background task, and detach local SSE observation without cancelling the server turn.
        case detachImmediately(ActiveChatTurn)
    }

    public enum ReattachCandidate: Equatable, Sendable {
        case none
        case remembered(ActiveChatTurn)
        case discoverActive(excluding: Set<ActiveChatTurn>)
    }

    public enum SubmissionFailureAction: Equatable, Sendable {
        case ignore
        case detached
        case stopped
        /// Server rejected or failed the turn after accepting it; clear remembered turn and report failure without
        /// restoring the draft as an unsent message.
        case failedAfterAcceptance
        /// The request was dispatched while suspending/backgrounding and failed with an ambiguous transport error
        /// before `event: user` arrived. Never auto-resend; reconcile via active turns and history on next activation.
        case deferRecoveryUntilActive(sessionID: String?)
        /// The request was already dispatched and failed with an ambiguous transport error before `event: user`
        /// arrived while observation was not yet marked suspended (for example an `.inactive` socket drop racing
        /// `.background` or a transient foreground drop). Never restore `failedTurn` or replay `POST /turns`;
        /// reconcile immediately via active turns and history, and surface an unconfirmed notice if still unknown.
        case verifyDispatchedSubmission(sessionID: String?)
        /// Definite pre-acceptance failure; restore the draft and allow the owner to retry.
        case failedBeforeAcceptance
        /// The server refused this exact draft revision because it was already sent (`draft_already_sent`). Nothing was
        /// stored for this request. It is not a busy turn and is never replayed or queued: the stored message decides
        /// whether this text was sent (`ChatDraftAlreadySentPolicy`), and otherwise the text stays with the owner.
        case draftAlreadySent(DraftAlreadySent)
        /// The server had already stored this exact press (`submission_received`). Whether it is this phone's press is
        /// decided against the press itself (`ChatHeldPress.verdict`); either way it is never replayed or queued.
        case submissionReceived(ChatSubmissionReceipt)
        /// The server holds the press's id for different words or files (`submission_conflict`). Nothing is proven, the
        /// request stays with its owner and is never replayed.
        case submissionConflict
        /// The submission was cancelled before `POST /turns` was ever dispatched (for example when the background
        /// handoff lease expired during attachment upload, initial session creation, or visual frame upload).
        /// Definitely not dispatched: restore untouched draft/attachments and keep explicit retry state without
        /// leaking across invalidated account epochs.
        case cancelledBeforeDispatch
        /// Stream dropped after acceptance; verify history before surfacing an unconfirmed-turn notice.
        case verifyHistory(turn: ActiveChatTurn)
    }

    public enum ReattachFailureAction: Equatable, Sendable {
        case ignore
        case detached
        case stopped
        case failed
        /// Reattach ended without a saved reply (`404 turnNotFound`, timeout, or stream drop). Verify history first;
        /// when `shouldDiscoverActive` is true (stale remembered turn), also check `listActiveTurns` excluding stale IDs.
        case verifyHistory(turn: ActiveChatTurn, shouldDiscoverActive: Bool)
    }

    public private(set) var activeToken: ObservationToken?
    public private(set) var activeTurn: ActiveChatTurn?
    public private(set) var isObservationSuspended = false
    public private(set) var isLookingUpActiveTurn = false
    public private(set) var hasDispatchedSubmission = false
    public private(set) var submissionSessionID: String?
    public private(set) var pendingSubmissionRecovery = false
    public private(set) var pendingSubmissionSessionID: String?
    public private(set) var rememberedTurn: ActiveChatTurn?
    public private(set) var staleTurns: Set<ActiveChatTurn> = []
    private var nextGeneration = 0

    public init() {}

    public var isSending: Bool { activeToken != nil }
    public var activeMessageID: String? { activeTurn?.messageId }
    public var needsRecoveryOnResume: Bool { rememberedTurn != nil || pendingSubmissionRecovery }

    /// Adopts persisted in-memory recovery state from a session-scoped store when Chat remounts after tab switches.
    public mutating func adoptSharedRecovery(
        rememberedTurn: ActiveChatTurn?,
        pendingSubmissionRecovery: Bool,
        pendingSubmissionSessionID: String?
    ) {
        if self.rememberedTurn == nil, let rememberedTurn, !staleTurns.contains(rememberedTurn) {
            self.rememberedTurn = rememberedTurn
        }
        if !self.pendingSubmissionRecovery && pendingSubmissionRecovery {
            self.pendingSubmissionRecovery = true
            self.pendingSubmissionSessionID = pendingSubmissionSessionID
        }
    }

    @discardableResult
    public mutating func beginSubmission(sessionID: String?) -> ObservationToken {
        nextGeneration += 1
        let token = ObservationToken(generation: nextGeneration, isReattach: false)
        activeToken = token
        activeTurn = nil
        isObservationSuspended = false
        isLookingUpActiveTurn = false
        hasDispatchedSubmission = false
        submissionSessionID = sessionID
        pendingSubmissionRecovery = false
        pendingSubmissionSessionID = nil
        rememberedTurn = nil
        staleTurns.removeAll()
        return token
    }

    public mutating func markSubmissionDispatched(sessionID: String, token: ObservationToken) {
        guard activeToken == token else { return }
        hasDispatchedSubmission = true
        submissionSessionID = sessionID
    }

    public mutating func recordUserAcknowledgement(
        turn: ActiveChatTurn,
        token: ObservationToken
    ) -> UserAcknowledgementAction {
        guard activeToken == token else { return .ignore }
        if activeTurn == nil {
            activeTurn = turn
        }
        let rootTurn = activeTurn ?? turn
        rememberedTurn = rootTurn
        pendingSubmissionRecovery = false
        pendingSubmissionSessionID = nil
        staleTurns.remove(rootTurn)
        if isObservationSuspended {
            return .detachImmediately(rootTurn)
        }
        return .continueObserving(rootTurn)
    }

    @discardableResult
    public mutating func recordTurnCompleted(token: ObservationToken) -> Bool {
        guard activeToken == token else { return false }
        if let activeTurn, rememberedTurn == activeTurn {
            rememberedTurn = nil
        }
        activeTurn = nil
        hasDispatchedSubmission = false
        submissionSessionID = nil
        pendingSubmissionRecovery = false
        pendingSubmissionSessionID = nil
        return true
    }

    public mutating func suspendObservation() -> SuspendAction {
        isObservationSuspended = true
        isLookingUpActiveTurn = false
        guard let token = activeToken else { return .none }
        if let activeTurn {
            rememberedTurn = activeTurn
            return .cancelLocalObservation(activeTurn)
        }
        if !token.isReattach {
            return .waitForServerAcknowledgement
        }
        return .none
    }

    public mutating func resumeObservation() {
        isObservationSuspended = false
    }

    public mutating func beginActiveTurnLookup() -> ReattachCandidate {
        guard !isObservationSuspended, activeToken == nil, !isLookingUpActiveTurn else {
            return .none
        }
        if let rememberedTurn, !staleTurns.contains(rememberedTurn) {
            isLookingUpActiveTurn = true
            return .remembered(rememberedTurn)
        }
        isLookingUpActiveTurn = true
        return .discoverActive(excluding: staleTurns)
    }

    public mutating func endActiveTurnLookup() {
        isLookingUpActiveTurn = false
    }

    public mutating func beginReattach(turn: ActiveChatTurn) -> ObservationToken? {
        guard !isObservationSuspended, activeToken == nil else { return nil }
        isLookingUpActiveTurn = false
        nextGeneration += 1
        let token = ObservationToken(generation: nextGeneration, isReattach: true)
        activeToken = token
        activeTurn = turn
        rememberedTurn = turn
        hasDispatchedSubmission = false
        submissionSessionID = turn.sessionId
        pendingSubmissionRecovery = false
        pendingSubmissionSessionID = nil
        return token
    }

    public mutating func recordSubmissionFailure(
        error: any Error,
        taskCancelled: Bool,
        token: ObservationToken
    ) -> SubmissionFailureAction {
        guard activeToken == token else { return .ignore }
        let acceptedTurn = activeTurn
        let ending = ChatTurnEnding.after(error: error, taskCancelled: taskCancelled, accepted: acceptedTurn != nil)

        if let acceptedTurn {
            switch ending {
            case .detached:
                rememberedTurn = acceptedTurn
                return .detached
            case .stopped:
                if rememberedTurn == acceptedTurn { rememberedTurn = nil }
                return .stopped
            case .failed:
                if rememberedTurn == acceptedTurn { rememberedTurn = nil }
                return .failedAfterAcceptance
            case .unconfirmed:
                if rememberedTurn == acceptedTurn { rememberedTurn = nil }
                return .verifyHistory(turn: acceptedTurn)
            }
        }

        if hasDispatchedSubmission &&
            Self.isAmbiguousHandoffTransportFailure(error: error, taskCancelled: taskCancelled) {
            pendingSubmissionRecovery = true
            pendingSubmissionSessionID = submissionSessionID
            if isObservationSuspended || taskCancelled || error is CancellationError {
                return .deferRecoveryUntilActive(sessionID: submissionSessionID)
            }
            return .verifyDispatchedSubmission(sessionID: submissionSessionID)
        }

        // A definite answer in the foreground. While suspended the refusal keeps the ordinary pre-acceptance path, which
        // publishes the retry for the model that is active again instead of settling here.
        if !taskCancelled, !isObservationSuspended, let refusal = (error as? JarvisChatClientError)?.draftRefusal {
            return .draftAlreadySent(refusal)
        }
        // The same holds for the server's answer about a press it already holds: it is definite, so it is settled where
        // it arrives, and never replayed.
        if !taskCancelled, !isObservationSuspended, let chatError = error as? JarvisChatClientError {
            switch chatError {
            case let .submissionReceived(receipt): return .submissionReceived(receipt)
            case .submissionConflict: return .submissionConflict
            default: break
            }
        }

        switch ending {
        case .detached:
            return .cancelledBeforeDispatch
        case .stopped:
            return .stopped
        case .failed, .unconfirmed:
            return .failedBeforeAcceptance
        }
    }

    public mutating func recordReattachFailure(
        error: any Error,
        taskCancelled: Bool,
        token: ObservationToken
    ) -> ReattachFailureAction {
        guard activeToken == token else { return .ignore }
        let turn = activeTurn
        let ending = ChatTurnEnding.after(error: error, taskCancelled: taskCancelled, accepted: true)

        switch ending {
        case .detached:
            if let turn { rememberedTurn = turn }
            return .detached
        case .stopped:
            if let turn, rememberedTurn == turn { rememberedTurn = nil }
            return .stopped
        case .failed:
            if let turn, rememberedTurn == turn { rememberedTurn = nil }
            return .failed
        case .unconfirmed:
            let isTurnNotFound = (error as? JarvisChatClientError) == .turnNotFound
            if let turn {
                if rememberedTurn == turn { rememberedTurn = nil }
                if isTurnNotFound { staleTurns.insert(turn) }
                return .verifyHistory(turn: turn, shouldDiscoverActive: isTurnNotFound)
            }
            return .detached
        }
    }

    @discardableResult
    public mutating func finishObservation(token: ObservationToken) -> Bool {
        guard activeToken == token else { return false }
        activeToken = nil
        activeTurn = nil
        hasDispatchedSubmission = false
        submissionSessionID = nil
        return true
    }

    public mutating func clearPendingSubmissionRecovery() {
        pendingSubmissionRecovery = false
        pendingSubmissionSessionID = nil
    }

    public mutating func clearRememberedTurn(matching turn: ActiveChatTurn) {
        if rememberedTurn == turn {
            rememberedTurn = nil
        }
    }

    /// Clears a remembered turn once history confirms its saved reply so returning later does not make a redundant reattach call.
    @discardableResult
    public mutating func reconcileHistoryConfirmation(page: ChatHistoryPage) -> ActiveChatTurn? {
        guard let remembered = rememberedTurn,
              activeToken == nil,
              page.confirmsReply(toTurn: remembered.messageId, inSession: remembered.sessionId) else {
            return nil
        }
        rememberedTurn = nil
        staleTurns.remove(remembered)
        return remembered
    }

    public mutating func resetForNewSession() {
        activeToken = nil
        activeTurn = nil
        isObservationSuspended = false
        isLookingUpActiveTurn = false
        hasDispatchedSubmission = false
        submissionSessionID = nil
        pendingSubmissionRecovery = false
        pendingSubmissionSessionID = nil
        rememberedTurn = nil
        staleTurns.removeAll()
    }

    private static func isAmbiguousHandoffTransportFailure(error: any Error, taskCancelled: Bool) -> Bool {
        if taskCancelled || error is CancellationError { return true }
        if let clientError = error as? JarvisClientError {
            switch clientError {
            case .networkFailure, .timedOut:
                return true
            default:
                return false
            }
        }
        if let chatError = error as? JarvisChatClientError {
            switch chatError {
            case .streamEnded, .reattachTimedOut:
                return true
            default:
                return false
            }
        }
        return false
    }
}

/// One request the owner has not sent and Retry still holds: words from Home or Search that arrived while a reply was
/// running, a failed request that only Retry carried when a newer turn started, or Mail's question waiting for the
/// running reply.
public struct ChatKeptRequest<Payload>: Identifiable {
    public let id: UUID
    public let payload: Payload
    /// Sent by itself once Chat is idle, unlike every other kept request, which only Retry sends.
    public let sendsWhenIdle: Bool

    public init(id: UUID = UUID(), payload: Payload, sendsWhenIdle: Bool = false) {
        self.id = id
        self.payload = payload
        self.sendsWhenIdle = sendsWhenIdle
    }
}

extension ChatKeptRequest: Equatable where Payload: Equatable {}
extension ChatKeptRequest: Sendable where Payload: Sendable {}

/// Requests kept apart from the composer, oldest first. Each is its own message: nothing is joined into the draft or
/// into another request, a later submission never clears them, and only an explicit release (Retry, Dismiss), the one
/// take of a request that waits for Chat to be idle, or the end of the account session removes one. Nothing here sends.
public struct ChatKeptRequestList<Payload> {
    public private(set) var requests: [ChatKeptRequest<Payload>] = []

    public init() {}

    public var first: ChatKeptRequest<Payload>? { requests.first }
    public var isEmpty: Bool { requests.isEmpty }

    /// Adds a request behind the ones already kept. A request that is already kept (same id) is not added twice.
    @discardableResult
    public mutating func keep(_ payload: Payload, id: UUID = UUID(), sendsWhenIdle: Bool = false) -> UUID {
        if !requests.contains(where: { $0.id == id }) {
            requests.append(ChatKeptRequest(id: id, payload: payload, sendsWhenIdle: sendsWhenIdle))
        }
        return id
    }

    /// Changes a request in place, keeping its turn in line. False when it is no longer kept (already retried or
    /// dismissed), so a late writer can never revive or duplicate it.
    @discardableResult
    public mutating func update(id: UUID, _ change: (inout Payload) -> Void) -> Bool {
        guard let index = requests.firstIndex(where: { $0.id == id }) else { return false }
        var payload = requests[index].payload
        change(&payload)
        requests[index] = ChatKeptRequest(id: id, payload: payload, sendsWhenIdle: requests[index].sendsWhenIdle)
        return true
    }

    /// Takes one request out, exactly once: a second release of the same id returns nil, so Retry cannot send it twice.
    @discardableResult
    public mutating func release(id: UUID) -> Payload? {
        guard let index = requests.firstIndex(where: { $0.id == id }) else { return nil }
        return requests.remove(at: index).payload
    }

    /// Takes the oldest request that waits for Chat to be idle, exactly once, so two screens never send it twice.
    public mutating func takeWaiting() -> Payload? {
        guard let index = requests.firstIndex(where: \.sendsWhenIdle) else { return nil }
        return requests.remove(at: index).payload
    }

    public mutating func removeAll() {
        requests.removeAll()
    }
}

extension ChatKeptRequestList: Equatable where Payload: Equatable {}
extension ChatKeptRequestList: Sendable where Payload: Sendable {}

/// History from `cursor` up to `newest` was read and holds no Chat message.
public struct ChatVoiceOnlyHistory: Equatable, Sendable {
    public let newest: Int64
    public let cursor: String

    public init(newest: Int64, cursor: String) {
        self.newest = newest
        self.cursor = cursor
    }

    /// Where a search about to read before `before` goes on: past this stretch when it has reached it.
    public func resume(before: String) -> String {
        guard let next = Int64(before), let end = Int64(cursor), next <= newest, next > end else { return before }
        return cursor
    }
}

/// Pure epoch-scoped recovery ledger backing `ChatTurnRecoveryStore`.
/// Synchronously isolates remembered turns, pre-ack handoff tracking, unconfirmed post-dispatch payloads, and
/// definitely-undispatched retry payloads to the active `sessionEpoch` so model recreation or account switches
/// never adopt stale data or accept late writes. Kept requests are independent of all of them: a new submission, a
/// remembered turn or a pending recovery never clears or joins them.
public struct ChatTurnRecoveryLedger<PendingPayload> {
    public private(set) var activeEpoch: Int
    public private(set) var isInvalidated = false
    public private(set) var rememberedTurn: ActiveChatTurn?
    public private(set) var pendingSubmission: PendingPayload?
    public private(set) var pendingSubmissionSessionID: String?
    public private(set) var undispatchedRetry: PendingPayload?
    public private(set) var undispatchedRetrySubmissionID: UUID?
    public private(set) var preAckSubmissionID: UUID?
    public private(set) var keptRequests = ChatKeptRequestList<PendingPayload>()
    /// An accepted reply whose stream was lost and whose end nothing has confirmed yet. While it is set, a request
    /// that waits for Chat to be idle stays kept, on this screen or a rebuilt one, and can still be released.
    public private(set) var unsettledReply: ActiveChatTurn?
    /// The conversation this account session last used, so a rebuilt screen stays in it without reading it again.
    public private(set) var chatSessionID: String?
    /// A stretch of History already read that holds no Chat message, so a later search goes on from where the last
    /// one stopped instead of reading it again.
    public private(set) var voiceOnlyHistory: ChatVoiceOnlyHistory?
    /// The Home message chosen for the next message, so a recreated Chat still shows it beside the synced draft.
    public private(set) var homeFollowUp: ChatHomeFollowUp?
    /// Root messages of the turns this device started. Any other running turn belongs to another device, so a model
    /// recreated mid-turn still tells its own turn from one it only attached to.
    public private(set) var ownedTurnMessageIDs: [String] = []
    private static var ownedTurnLimit: Int { 32 }

    public init(initialEpoch: Int = 0) {
        self.activeEpoch = initialEpoch
    }

    public var hasPendingSubmissionRecovery: Bool {
        pendingSubmission != nil || pendingSubmissionSessionID != nil
    }

    public var hasUndispatchedRetry: Bool {
        undispatchedRetry != nil
    }

    public var hasPreAckSubmission: Bool {
        preAckSubmissionID != nil
    }

    /// Synchronously invalidates the current session epoch on sign-out, session revocation, or 401 expiry before
    /// SwiftUI tears down or recreates the authenticated shell. Later writes for the invalidated epoch are rejected.
    public mutating func invalidate() {
        isInvalidated = true
        rememberedTurn = nil
        pendingSubmission = nil
        pendingSubmissionSessionID = nil
        undispatchedRetry = nil
        undispatchedRetrySubmissionID = nil
        preAckSubmissionID = nil
        keptRequests.removeAll()
        unsettledReply = nil
        chatSessionID = nil
        voiceOnlyHistory = nil
        ownedTurnMessageIDs = []
        homeFollowUp = nil
    }

    /// Synchronously advances to `epoch`. Returns `true` when the epoch changed and prior epoch state was cleared.
    @discardableResult
    public mutating func activate(epoch: Int) -> Bool {
        guard epoch > activeEpoch else { return false }
        activeEpoch = epoch
        isInvalidated = false
        rememberedTurn = nil
        pendingSubmission = nil
        pendingSubmissionSessionID = nil
        undispatchedRetry = nil
        undispatchedRetrySubmissionID = nil
        preAckSubmissionID = nil
        keptRequests.removeAll()
        unsettledReply = nil
        chatSessionID = nil
        voiceOnlyHistory = nil
        ownedTurnMessageIDs = []
        homeFollowUp = nil
        return true
    }

    public mutating func reset(toEpoch epoch: Int) {
        activeEpoch = max(activeEpoch, epoch)
        isInvalidated = false
        rememberedTurn = nil
        pendingSubmission = nil
        pendingSubmissionSessionID = nil
        undispatchedRetry = nil
        undispatchedRetrySubmissionID = nil
        preAckSubmissionID = nil
        keptRequests.removeAll()
        unsettledReply = nil
        chatSessionID = nil
        voiceOnlyHistory = nil
        ownedTurnMessageIDs = []
        homeFollowUp = nil
    }

    public func isCurrent(epoch: Int) -> Bool {
        !isInvalidated && epoch == activeEpoch
    }

    public mutating func setHomeFollowUp(_ followUp: ChatHomeFollowUp?, epoch: Int) {
        guard isCurrent(epoch: epoch) else { return }
        homeFollowUp = followUp
    }

    @discardableResult
    public mutating func recordOwnedTurn(messageID: String, epoch: Int) -> Bool {
        guard isCurrent(epoch: epoch) else { return false }
        if !ownedTurnMessageIDs.contains(messageID) {
            ownedTurnMessageIDs.append(messageID)
            if ownedTurnMessageIDs.count > Self.ownedTurnLimit { ownedTurnMessageIDs.removeFirst() }
        }
        return true
    }

    public func isOwnedTurn(messageID: String, epoch: Int) -> Bool {
        isCurrent(epoch: epoch) && ownedTurnMessageIDs.contains(messageID)
    }

    @discardableResult
    public mutating func remember(_ turn: ActiveChatTurn, epoch: Int) -> Bool {
        guard isCurrent(epoch: epoch) else { return false }
        rememberedTurn = turn
        pendingSubmission = nil
        pendingSubmissionSessionID = nil
        undispatchedRetry = nil
        undispatchedRetrySubmissionID = nil
        return true
    }

    @discardableResult
    public mutating func clearRememberedTurn(matching turn: ActiveChatTurn? = nil, epoch: Int) -> Bool {
        guard isCurrent(epoch: epoch) else { return false }
        guard turn == nil || rememberedTurn == turn else { return false }
        rememberedTurn = nil
        return true
    }

    @discardableResult
    public mutating func markPendingSubmission(
        sessionID: String?,
        payload: PendingPayload?,
        epoch: Int
    ) -> Bool {
        guard isCurrent(epoch: epoch) else { return false }
        pendingSubmissionSessionID = sessionID
        pendingSubmission = payload
        undispatchedRetry = nil
        undispatchedRetrySubmissionID = nil
        return true
    }

    /// Publishes an unconfirmed post-dispatch submission at most once for the currently owned pre-ack submission,
    /// atomically closing pre-ack ownership so a late unwind cannot overwrite a newer submission in the same epoch.
    @discardableResult
    public mutating func publishPendingSubmission(
        sessionID: String?,
        payload: PendingPayload?,
        submissionID: UUID,
        epoch: Int
    ) -> Bool {
        guard isCurrent(epoch: epoch), preAckSubmissionID == submissionID else { return false }
        preAckSubmissionID = nil
        pendingSubmissionSessionID = sessionID
        pendingSubmission = payload
        undispatchedRetry = nil
        undispatchedRetrySubmissionID = nil
        return true
    }

    @discardableResult
    public mutating func clearPendingSubmission(epoch: Int) -> Bool {
        guard isCurrent(epoch: epoch) else { return false }
        pendingSubmission = nil
        pendingSubmissionSessionID = nil
        return true
    }

    @discardableResult
    public mutating func markUndispatchedRetry(_ payload: PendingPayload, epoch: Int) -> Bool {
        guard isCurrent(epoch: epoch), !hasPendingSubmissionRecovery else { return false }
        undispatchedRetry = payload
        undispatchedRetrySubmissionID = nil
        return true
    }

    /// Publishes a definitely-undispatched retry payload at most once for the currently owned pre-ack submission,
    /// atomically closing pre-ack ownership so a late `cancelledBeforeDispatch` / `failedBeforeAcceptance` unwind
    /// after dismiss, explicit Retry, newer draft, or a newer send in the same epoch cannot republish stale state.
    @discardableResult
    public mutating func publishUndispatchedRetry(
        _ payload: PendingPayload,
        submissionID: UUID,
        epoch: Int
    ) -> Bool {
        guard isCurrent(epoch: epoch),
              !hasPendingSubmissionRecovery,
              preAckSubmissionID == submissionID else {
            return false
        }
        preAckSubmissionID = nil
        undispatchedRetry = payload
        undispatchedRetrySubmissionID = submissionID
        return true
    }

    @discardableResult
    public mutating func clearUndispatchedRetry(epoch: Int) -> Bool {
        guard isCurrent(epoch: epoch) else { return false }
        undispatchedRetry = nil
        undispatchedRetrySubmissionID = nil
        return true
    }

    @discardableResult
    public mutating func beginPreAckSubmission(id: UUID, epoch: Int) -> Bool {
        guard isCurrent(epoch: epoch) else { return false }
        preAckSubmissionID = id
        undispatchedRetry = nil
        undispatchedRetrySubmissionID = nil
        return true
    }

    @discardableResult
    public mutating func finishPreAckSubmission(id: UUID, epoch: Int) -> Bool {
        guard isCurrent(epoch: epoch), preAckSubmissionID == id else { return false }
        preAckSubmissionID = nil
        return true
    }

    /// Keeps a request apart behind the ones already kept. Touches nothing else in the ledger.
    @discardableResult
    public mutating func keepRequest(
        _ payload: PendingPayload, id: UUID = UUID(), epoch: Int, sendsWhenIdle: Bool = false
    ) -> UUID? {
        guard isCurrent(epoch: epoch) else { return nil }
        return keptRequests.keep(payload, id: id, sendsWhenIdle: sendsWhenIdle)
    }

    public mutating func setChatSessionID(_ id: String, epoch: Int) {
        guard isCurrent(epoch: epoch) else { return }
        chatSessionID = id
    }

    public mutating func setVoiceOnlyHistory(_ span: ChatVoiceOnlyHistory, epoch: Int) {
        guard isCurrent(epoch: epoch) else { return }
        voiceOnlyHistory = span
    }

    /// Nil clears it. False when nothing changed or the epoch moved on.
    @discardableResult
    public mutating func setUnsettledReply(_ turn: ActiveChatTurn?, epoch: Int) -> Bool {
        guard isCurrent(epoch: epoch), unsettledReply != turn else { return false }
        unsettledReply = turn
        return true
    }

    @discardableResult
    public mutating func takeWaitingRequest(epoch: Int) -> PendingPayload? {
        guard isCurrent(epoch: epoch), unsettledReply == nil else { return nil }
        return keptRequests.takeWaiting()
    }

    /// Moves the unconfirmed post-dispatch submission into the kept requests in one step, so the request is in exactly
    /// one place at every moment. Only the first caller gets an id: a second resolver (this model or a rebuilt one) finds
    /// the slot already empty and keeps nothing, so one lost request is never kept twice. Nil when nothing is pending or
    /// the epoch moved on.
    @discardableResult
    public mutating func keepPendingSubmissionApart(_ payload: PendingPayload, id: UUID = UUID(), epoch: Int) -> UUID? {
        guard isCurrent(epoch: epoch), hasPendingSubmissionRecovery else { return nil }
        pendingSubmission = nil
        pendingSubmissionSessionID = nil
        return keptRequests.keep(payload, id: id)
    }

    @discardableResult
    public mutating func updateKeptRequest(id: UUID, epoch: Int, _ change: (inout PendingPayload) -> Void) -> Bool {
        guard isCurrent(epoch: epoch) else { return false }
        return keptRequests.update(id: id, change)
    }

    @discardableResult
    public mutating func releaseKeptRequest(id: UUID, epoch: Int) -> PendingPayload? {
        guard isCurrent(epoch: epoch) else { return nil }
        return keptRequests.release(id: id)
    }
}

extension ChatTurnRecoveryLedger: Equatable where PendingPayload: Equatable {}
extension ChatTurnRecoveryLedger: Sendable where PendingPayload: Sendable {}

/// Owns a single background-task handle and guarantees its end closure runs at most once — synchronously on
/// explicit end/expiration or asynchronously on `deinit` — even when expiration races invalidation or model release.
public final class ChatBackgroundTaskLease: @unchecked Sendable {
    private let lock = NSLock()
    private var onEnd: (@Sendable (_ synchronous: Bool) -> Void)?
    private var ended = false

    public init() {}

    public func install(_ onEnd: @escaping @Sendable (_ synchronous: Bool) -> Void) {
        let immediateEnd: (@Sendable (_ synchronous: Bool) -> Void)?
        lock.lock()
        if ended {
            immediateEnd = onEnd
        } else {
            self.onEnd = onEnd
            immediateEnd = nil
        }
        lock.unlock()
        immediateEnd?(true)
    }

    @discardableResult
    public func end(synchronous: Bool = true) -> Bool {
        let handler: (@Sendable (_ synchronous: Bool) -> Void)?
        lock.lock()
        if ended {
            lock.unlock()
            return false
        }
        ended = true
        handler = onEnd
        onEnd = nil
        lock.unlock()
        handler?(synchronous)
        return true
    }

    deinit {
        _ = end(synchronous: false)
    }
}

public final class ChatTurnRecoveryObserverToken: @unchecked Sendable {
    private let lock = NSLock()
    private var remove: (@Sendable () -> Void)?

    public init(remove: @escaping @Sendable () -> Void) {
        self.remove = remove
    }

    public func cancel() {
        lock.lock()
        let handler = remove
        remove = nil
        lock.unlock()
        handler?()
    }

    deinit {
        cancel()
    }
}

/// Session-scoped handoff store owned above `ContentView` so switching tabs or backgrounding while on another
/// destination never loses an acknowledged turn, orphans an unacknowledged submission, or leaks across account changes.
@MainActor
public final class ChatTurnRecoveryStore<PendingPayload> {
    private var ledger: ChatTurnRecoveryLedger<PendingPayload>
    private var activeSubmissionTasks: [UUID: Task<Void, Never>] = [:]
    private var activeLeases: [UUID: ChatBackgroundTaskLease] = [:]
    private var preAckWaiters: [UUID: CheckedContinuation<Void, Never>] = [:]
    private var stateObservers: [UUID: @MainActor () -> Void] = [:]

    public init(initialEpoch: Int = 0) {
        self.ledger = ChatTurnRecoveryLedger(initialEpoch: initialEpoch)
    }

    /// Synchronously invalidates the active account session on sign-out, revocation, or 401 expiry — even while
    /// off Chat or before SwiftUI destroys `ContentView` via `signOutGeneration`. Cancels in-flight pre-ack tasks,
    /// releases tracked background task leases synchronously, and resumes every waiter exactly once.
    public func invalidate() {
        ledger.invalidate()
        cancelAllSubmissionTasks()
        endAllActiveLeasesSynchronously()
        resumeAllPreAckWaiters()
        notifyObservers()
    }

    public func activate(epoch: Int) {
        guard ledger.activate(epoch: epoch) else { return }
        cancelAllSubmissionTasks()
        endAllActiveLeasesSynchronously()
        resumeAllPreAckWaiters()
        notifyObservers()
    }

    public func reset(toEpoch epoch: Int? = nil) {
        let targetEpoch = epoch ?? ledger.activeEpoch
        ledger.reset(toEpoch: targetEpoch)
        cancelAllSubmissionTasks()
        endAllActiveLeasesSynchronously()
        resumeAllPreAckWaiters()
        notifyObservers()
    }

    public func isCurrent(epoch: Int) -> Bool {
        ledger.isCurrent(epoch: epoch)
    }

    public func homeFollowUp(epoch: Int) -> ChatHomeFollowUp? {
        ledger.isCurrent(epoch: epoch) ? ledger.homeFollowUp : nil
    }

    public func setHomeFollowUp(_ followUp: ChatHomeFollowUp?, epoch: Int) {
        ledger.setHomeFollowUp(followUp, epoch: epoch)
    }

    public func rememberedTurn(epoch: Int) -> ActiveChatTurn? {
        guard ledger.isCurrent(epoch: epoch) else { return nil }
        return ledger.rememberedTurn
    }

    public func hasPendingSubmissionRecovery(epoch: Int) -> Bool {
        guard ledger.isCurrent(epoch: epoch) else { return false }
        return ledger.hasPendingSubmissionRecovery
    }

    public func pendingSubmissionSessionID(epoch: Int) -> String? {
        guard ledger.isCurrent(epoch: epoch) else { return nil }
        return ledger.pendingSubmissionSessionID
    }

    public func pendingSubmission(epoch: Int) -> PendingPayload? {
        guard ledger.isCurrent(epoch: epoch) else { return nil }
        return ledger.pendingSubmission
    }

    public func undispatchedRetry(epoch: Int) -> PendingPayload? {
        guard ledger.isCurrent(epoch: epoch) else { return nil }
        return ledger.undispatchedRetry
    }

    public func undispatchedRetrySubmissionID(epoch: Int) -> UUID? {
        guard ledger.isCurrent(epoch: epoch) else { return nil }
        return ledger.undispatchedRetrySubmissionID
    }

    public func hasActivePreAckSubmission(epoch: Int) -> Bool {
        ledger.isCurrent(epoch: epoch) && ledger.hasPreAckSubmission
    }

    /// The requests kept apart from the composer, oldest first. They survive the Chat model being recreated.
    public func keptRequests(epoch: Int) -> [ChatKeptRequest<PendingPayload>] {
        guard ledger.isCurrent(epoch: epoch) else { return [] }
        return ledger.keptRequests.requests
    }

    @discardableResult
    public func keepRequest(
        _ payload: PendingPayload, id: UUID = UUID(), epoch: Int, sendsWhenIdle: Bool = false
    ) -> UUID? {
        guard let kept = ledger.keepRequest(payload, id: id, epoch: epoch, sendsWhenIdle: sendsWhenIdle) else {
            return nil
        }
        notifyObservers()
        return kept
    }

    public func chatSessionID(epoch: Int) -> String? {
        ledger.isCurrent(epoch: epoch) ? ledger.chatSessionID : nil
    }

    public func setChatSessionID(_ id: String, epoch: Int) {
        ledger.setChatSessionID(id, epoch: epoch)
    }

    public func voiceOnlyHistory(epoch: Int) -> ChatVoiceOnlyHistory? {
        ledger.isCurrent(epoch: epoch) ? ledger.voiceOnlyHistory : nil
    }

    public func setVoiceOnlyHistory(_ span: ChatVoiceOnlyHistory, epoch: Int) {
        ledger.setVoiceOnlyHistory(span, epoch: epoch)
    }

    public func unsettledReply(epoch: Int) -> ActiveChatTurn? {
        ledger.isCurrent(epoch: epoch) ? ledger.unsettledReply : nil
    }

    /// Observers hear of the change, so a waiting request goes once the reply is settled.
    public func setUnsettledReply(_ turn: ActiveChatTurn?, epoch: Int) {
        guard ledger.setUnsettledReply(turn, epoch: epoch) else { return }
        notifyObservers()
    }

    /// Takes the oldest request waiting for Chat to be idle, exactly once.
    public func takeWaitingRequest(epoch: Int) -> PendingPayload? {
        guard let payload = ledger.takeWaitingRequest(epoch: epoch) else { return nil }
        notifyObservers()
        return payload
    }

    /// Settles the unconfirmed submission by keeping it apart, whole, where a rebuilt screen and model read it again.
    /// Nil when another resolver already took it or the epoch moved on, so the caller keeps nothing of its own.
    @discardableResult
    public func keepPendingSubmissionApart(_ payload: PendingPayload, id: UUID = UUID(), epoch: Int) -> UUID? {
        guard let kept = ledger.keepPendingSubmissionApart(payload, id: id, epoch: epoch) else { return nil }
        notifyObservers()
        return kept
    }

    /// Changes a kept request where it stands, so it keeps its turn in line. False when it is gone or the epoch moved on.
    @discardableResult
    public func updateKeptRequest(id: UUID, epoch: Int, _ change: (inout PendingPayload) -> Void) -> Bool {
        guard ledger.updateKeptRequest(id: id, epoch: epoch, change) else { return false }
        notifyObservers()
        return true
    }

    /// Takes one kept request out, exactly once, for Retry or Dismiss.
    @discardableResult
    public func releaseKeptRequest(id: UUID, epoch: Int) -> PendingPayload? {
        guard let payload = ledger.releaseKeptRequest(id: id, epoch: epoch) else { return nil }
        notifyObservers()
        return payload
    }

    public func observeStateChanges(_ handler: @escaping @MainActor () -> Void) -> ChatTurnRecoveryObserverToken {
        let id = UUID()
        stateObservers[id] = handler
        return ChatTurnRecoveryObserverToken { [weak self] in
            guard let self else { return }
            Task { @MainActor [weak self] in
                self?.stateObservers.removeValue(forKey: id)
            }
        }
    }

    public func registerBackgroundLease(_ lease: ChatBackgroundTaskLease, epoch: Int) -> UUID? {
        guard ledger.isCurrent(epoch: epoch) else {
            _ = lease.end(synchronous: true)
            return nil
        }
        let id = UUID()
        activeLeases[id] = lease
        return id
    }

    public func unregisterBackgroundLease(id: UUID) {
        activeLeases.removeValue(forKey: id)
    }

    public func remember(_ turn: ActiveChatTurn, epoch: Int) {
        guard ledger.remember(turn, epoch: epoch) else { return }
        notifyObservers()
    }

    /// Records that this device started the turn, so a recreated model never takes it for another device's reply.
    public func recordOwnedTurn(messageID: String, epoch: Int) {
        ledger.recordOwnedTurn(messageID: messageID, epoch: epoch)
    }

    public func isOwnedTurn(messageID: String, epoch: Int) -> Bool {
        ledger.isOwnedTurn(messageID: messageID, epoch: epoch)
    }

    public func clearRememberedTurn(matching turn: ActiveChatTurn? = nil, epoch: Int) {
        guard ledger.clearRememberedTurn(matching: turn, epoch: epoch) else { return }
        notifyObservers()
    }

    @discardableResult
    public func publishPendingSubmission(
        sessionID: String?,
        payload: PendingPayload?,
        submissionID: UUID,
        epoch: Int
    ) -> Bool {
        guard ledger.publishPendingSubmission(
            sessionID: sessionID,
            payload: payload,
            submissionID: submissionID,
            epoch: epoch
        ) else { return false }
        resumeAllPreAckWaiters()
        notifyObservers()
        return true
    }

    public func clearPendingSubmission(epoch: Int) {
        guard ledger.clearPendingSubmission(epoch: epoch) else { return }
        notifyObservers()
    }

    @discardableResult
    public func publishUndispatchedRetry(
        _ payload: PendingPayload,
        submissionID: UUID,
        epoch: Int
    ) -> Bool {
        guard ledger.publishUndispatchedRetry(payload, submissionID: submissionID, epoch: epoch) else { return false }
        resumeAllPreAckWaiters()
        notifyObservers()
        return true
    }

    public func clearUndispatchedRetry(epoch: Int) {
        guard ledger.clearUndispatchedRetry(epoch: epoch) else { return }
        notifyObservers()
    }

    @discardableResult
    public func beginPreAckSubmission(id: UUID, epoch: Int, task: Task<Void, Never>) -> Bool {
        guard ledger.beginPreAckSubmission(id: id, epoch: epoch) else {
            task.cancel()
            return false
        }
        activeSubmissionTasks[id] = task
        notifyObservers()
        return true
    }

    @discardableResult
    public func finishPreAckSubmission(id: UUID, epoch: Int) -> Bool {
        guard ledger.finishPreAckSubmission(id: id, epoch: epoch) else { return false }
        resumeAllPreAckWaiters()
        notifyObservers()
        return true
    }

    public func endSubmissionTask(id: UUID, epoch: Int) {
        activeSubmissionTasks.removeValue(forKey: id)
        if ledger.finishPreAckSubmission(id: id, epoch: epoch) {
            resumeAllPreAckWaiters()
            notifyObservers()
        }
    }

    /// Waits only until the shared submission receives `event: user`, exits, expires, or its epoch changes — never for
    /// the entire SSE stream to complete.
    public func waitForPreAckHandoff(epoch: Int) async {
        guard !Task.isCancelled, ledger.isCurrent(epoch: epoch), ledger.hasPreAckSubmission else { return }
        let waiterID = UUID()
        await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                guard ledger.isCurrent(epoch: epoch), ledger.hasPreAckSubmission, !Task.isCancelled else {
                    continuation.resume()
                    return
                }
                preAckWaiters[waiterID] = continuation
            }
        } onCancel: {
            Task { @MainActor [weak self] in
                self?.resumePreAckWaiter(id: waiterID)
            }
        }
    }

    private func resumePreAckWaiter(id: UUID) {
        preAckWaiters.removeValue(forKey: id)?.resume()
    }

    private func resumeAllPreAckWaiters() {
        let waiters = Array(preAckWaiters.values)
        preAckWaiters.removeAll()
        for waiter in waiters {
            waiter.resume()
        }
    }

    private func cancelAllSubmissionTasks() {
        let tasks = Array(activeSubmissionTasks.values)
        activeSubmissionTasks.removeAll()
        for task in tasks {
            task.cancel()
        }
    }

    private func endAllActiveLeasesSynchronously() {
        let leases = Array(activeLeases.values)
        activeLeases.removeAll()
        for lease in leases {
            _ = lease.end(synchronous: true)
        }
    }

    private func notifyObservers() {
        let observers = Array(stateObservers.values)
        for observer in observers {
            observer()
        }
    }
}

/// Guards late follow-up steering tasks against restarting a turn or restoring old account text after
/// sign-out, 401 session invalidation, or session identity reset.
public enum ChatSteeringContinuationPolicy {
    public static func isAuthInvalidationError(_ error: any Error) -> Bool {
        guard let clientError = error as? JarvisClientError else { return false }
        switch clientError {
        case .signInRequired, .notOwner, .httpStatus(401):
            return true
        default:
            return false
        }
    }

    public static func canContinue(taskCancelled: Bool, isSessionValid: Bool) -> Bool {
        !taskCancelled && isSessionValid
    }

    /// `POST /turns` answers 409 for several reasons: the conversation is still answering, the shared tab or Windows
    /// workspace changed, or a visual frame was already received. The status alone proves none of them, so a 409 never
    /// queues or posts anything by itself. The caller may still look up the running turn of that session to show it,
    /// because that lookup is the only proof a turn exists.
    public static func shouldAttachRunningTurn(after error: any Error, refusedSessionID: String?) -> Bool {
        guard refusedSessionID != nil,
              let clientError = error as? JarvisClientError,
              case .httpStatus(409) = clientError else { return false }
        return true
    }

    /// What happens to a new request the server refused.
    public enum RefusedTurnOutcome: Equatable, Sendable {
        /// Send it as its own turn once the running one ends. It is never a correction of that turn.
        case queueAsNextTurn
        /// Restore it to the composer and Retry. Nothing is sent without the owner.
        case keepRecoverable
    }

    /// The server's own statement that it refused exactly this submission because the conversation was busy, and
    /// saved nothing, and that it deduplicates a replay of the same submission on one key shared by every device, so
    /// replaying it once cannot duplicate it. Both parts are needed: a lookup that finds a running reply proves no
    /// rejection, and a replay without a shared key could still be accepted twice. The wire carries no such marker,
    /// submission identity or key yet, so the app has no way to build one: nothing may be inferred from the HTTP
    /// status or from a lookup. It gates every delayed replay, the automatic queue and the owner's explicit Retry alike.
    public struct ConfirmedBusyCollision: Equatable, Sendable {
        public let sessionID: String
        public let submissionID: UUID
        /// The key the server deduplicates this submission on. A replay is safe only under this very key.
        public let idempotencyKey: UUID

        public init(sessionID: String, submissionID: UUID, idempotencyKey: UUID) {
            self.sessionID = sessionID
            self.submissionID = submissionID
            self.idempotencyKey = idempotencyKey
        }

        /// True only for this exact session and submission, with the replay key being that submission's own.
        public func confirms(sessionID: String, submissionID: UUID) -> Bool {
            self.sessionID == sessionID && self.submissionID == submissionID && idempotencyKey == submissionID
        }
    }

    /// Decided synchronously after the active-turn lookup, which awaits the network: the account may have changed
    /// or the conversation may follow another session by now. A request queues behind the running turn only when the
    /// server confirmed a busy collision for this exact session and submission under the shared idempotency key, the
    /// running turn belongs to that session, and it was not queued before. Every other refusal, including a bare 409,
    /// leaves the whole request with the owner, who may queue it with Retry only on the same confirmation
    /// (`busyRefusal`, `canQueueRetry`) and otherwise once the reply has ended. A queued request is never steered into
    /// the running turn. Only plain text queues by itself: a request with attachments or a live frame always waits
    /// for the owner's own Retry.
    public static func refusedTurnOutcome(
        refusedSessionID: String?,
        refusedSubmissionID: UUID?,
        confirmedBusy: ConfirmedBusyCollision?,
        currentSessionID: String?,
        runningTurn: ActiveChatTurn?,
        isSessionValid: Bool,
        hasAttachments: Bool,
        hasVisualFrame: Bool,
        alreadyQueuedAfterRefusal: Bool
    ) -> RefusedTurnOutcome {
        guard isSessionValid, let refusedSessionID, let refusedSubmissionID,
              let confirmedBusy,
              confirmedBusy.confirms(sessionID: refusedSessionID, submissionID: refusedSubmissionID),
              currentSessionID == refusedSessionID,
              runningTurn?.sessionId == refusedSessionID,
              !hasAttachments, !hasVisualFrame,
              !alreadyQueuedAfterRefusal else { return .keepRecoverable }
        return .queueAsNextTurn
    }

    /// What a refused request remembers about its refusal: the server confirmed it refused exactly this submission
    /// because the conversation was busy, saved nothing, and deduplicates a replay on a key shared across devices, and
    /// the same conversation has this turn running. It is the only thing that lets an explicit Retry wait behind that
    /// turn. It is never built from a bare 409 or a lookup, a transport failure, a stream that ended, or any
    /// submission whose acceptance is unknown, because replaying those could duplicate the request.
    public struct BusyRefusal: Equatable, Sendable {
        public let sessionID: String
        public let runningTurnMessageID: String
        /// The key the server deduplicates this submission on. The delayed replay must send exactly this key.
        public let idempotencyKey: UUID
        /// The request already waited behind a running turn once and was refused again.
        public let alreadyQueued: Bool

        public init(sessionID: String, runningTurnMessageID: String, idempotencyKey: UUID, alreadyQueued: Bool) {
            self.sessionID = sessionID
            self.runningTurnMessageID = runningTurnMessageID
            self.idempotencyKey = idempotencyKey
            self.alreadyQueued = alreadyQueued
        }
    }

    /// Built from the same typed confirmation as `refusedTurnOutcome`, after the active-turn lookup of the refused
    /// session. The lookup only says which reply is running: it cannot prove the server rejected this submission, so
    /// without the confirmation for this exact session and submission the refusal stays an ordinary failure, even
    /// for an explicit Retry.
    public static func busyRefusal(
        confirmedBusy: ConfirmedBusyCollision?,
        refusedSessionID: String?,
        refusedSubmissionID: UUID?,
        runningTurn: ActiveChatTurn?,
        alreadyQueuedAfterRefusal: Bool
    ) -> BusyRefusal? {
        guard let confirmedBusy, let refusedSessionID, let refusedSubmissionID,
              confirmedBusy.confirms(sessionID: refusedSessionID, submissionID: refusedSubmissionID),
              let runningTurn, runningTurn.sessionId == refusedSessionID else { return nil }
        return BusyRefusal(
            sessionID: refusedSessionID,
            runningTurnMessageID: runningTurn.messageId,
            idempotencyKey: confirmedBusy.idempotencyKey,
            alreadyQueued: alreadyQueuedAfterRefusal
        )
    }

    /// Retry while a reply is running waits behind that same reply, once. It needs the confirmed busy refusal of this
    /// request, the same conversation, and the very turn the refusal was shown with still running. Without that
    /// confirmation, and after a refusal following one wait, a different running turn or an account change, Retry
    /// stays with the owner and becomes available when the reply has ended.
    public static func canQueueRetry(
        refusal: BusyRefusal?,
        currentSessionID: String?,
        runningTurn: ActiveChatTurn?,
        isSessionValid: Bool
    ) -> Bool {
        guard isSessionValid, let refusal, !refusal.alreadyQueued,
              currentSessionID == refusal.sessionID,
              let runningTurn, runningTurn.sessionId == refusal.sessionID,
              runningTurn.messageId == refusal.runningTurnMessageID else { return false }
        return true
    }

    /// When the owner's Retry of a refused request can run.
    public enum RetryAvailability: Equatable, Sendable {
        /// No reply runs: Retry sends the whole request now.
        case now
        /// A reply runs and the server confirmed this exact request was refused as busy: Retry waits behind it, once.
        case behindRunningReply
        /// A reply runs and nothing proves a delayed replay is safe. The request stays whole and Retry opens when the
        /// reply has ended; nothing is replayed by itself.
        case afterReplyEnds
    }

    public static func retryAvailability(
        replyRunning: Bool,
        refusal: BusyRefusal?,
        currentSessionID: String?,
        runningTurn: ActiveChatTurn?,
        isSessionValid: Bool
    ) -> RetryAvailability {
        guard replyRunning else { return .now }
        return canQueueRetry(
            refusal: refusal, currentSessionID: currentSessionID, runningTurn: runningTurn, isSessionValid: isSessionValid
        ) ? .behindRunningReply : .afterReplyEnds
    }

    /// What happens to the live frame a request carried when it starts again, after a Retry or a wait in line. The
    /// stored picture is old by then, and the model reads it as what is on screen now, so it is never sent again.
    public enum CarriedFrame: Equatable, Sendable {
        /// The request carried no frame.
        case notCarried
        /// Send a new frame from the same share instead of the stored one.
        case refreshed
        /// The share the frame came from is gone. The request stays whole with the owner: its frame is neither
        /// dropped nor replaced by the old picture.
        case unavailable
    }

    /// `carriedShare` and `freshShare` say which broadcast each frame came from. Once either names its share, both must
    /// name the same one: a frame of one share is never refreshed from another or later share, nor from a frame whose
    /// share is unknown, and the request stays `.unavailable` and whole with the owner. Only two frames that name no
    /// share at all keep the plain rule that the kind of source matches.
    public static func carriedFrame(
        carried: VoiceScreenSource?,
        fresh: VoiceScreenSource?,
        carriedShare: String? = nil,
        freshShare: String? = nil
    ) -> CarriedFrame {
        guard let carried else { return .notCarried }
        guard fresh == carried else { return .unavailable }
        if (carriedShare != nil || freshShare != nil) && carriedShare != freshShare { return .unavailable }
        return .refreshed
    }

    /// Why text joins the composer's follow-up path while a turn runs.
    public enum FollowUpIntent: Equatable, Sendable {
        /// The owner pressed Send while a reply ran; the text joins that exact turn.
        case steerRunningTurn
        /// A new request that only waits for the running turn to end and then starts its own turn.
        case newTurnAfterRunningTurn

        /// Only a whole request may start its own turn when nothing was posted. A steer for a reply that is gone or
        /// changed goes back to the composer: it is never turned into a new request.
        public var mayStartAsNewRequest: Bool { self == .newTurnAfterRunningTurn }
    }

    /// True while the composer still shows the request the server refused: the restored text, untouched since.
    public static func composerCarriesRefusedRequest(
        composerText: String,
        composerRevision: UUID,
        requestText: String,
        restoredRevision: UUID?
    ) -> Bool {
        restoredRevision == composerRevision && composerText == requestText
    }

    /// Whether Send, pressed while a reply runs, may add the composer's text to it.
    public enum SteerAvailability: Equatable, Sendable {
        /// Post the text into the running turn.
        case steer
        /// The composer still holds the refused request, which Retry would send a second time.
        case needsOwnText
        /// Steering carries text only and would split the request from its files.
        case needsTextOnly
    }

    public static func steerAvailability(
        composerCarriesRefusedRequest: Bool,
        hasPendingAttachments: Bool
    ) -> SteerAvailability {
        guard !composerCarriesRefusedRequest else { return .needsOwnText }
        guard !hasPendingAttachments else { return .needsTextOnly }
        return .steer
    }

    /// Where text that Home or Search hands to Chat goes. An unsent draft and its attachments belong to the owner
    /// and are never overwritten, and a draft is never sent along with words it did not contain, nor are two hand-offs
    /// ever joined into one message. Whether the composer is the hand-off's own is decided by structure (empty with no
    /// attachments) or by the hand-off's own claim, never by comparing the words with the draft.
    public enum HandoffPlacement: Equatable, Sendable {
        /// The hand-off carried no words, or it already placed them once and the composer has been the owner's since.
        /// Nothing changes and nothing is sent, least of all the draft already there.
        case nothingToPlace
        /// The composer is free (empty with no attachments, or already placed by this very hand-off): the words take
        /// its place and are sent at once, the way a typed message is.
        case sendAtOnce
        /// The composer holds an unrelated draft or attachments and no reply runs: the words are sent as a message of
        /// their own and the draft and its attachments stay exactly as they were.
        case sendApart
        /// A reply runs. Nothing is sent and the composer, its attachments and the saved draft are not touched: the
        /// words are kept as a request of their own, one per hand-off, and the owner's Retry sends exactly that request
        /// once the reply has ended. Send and Steer of the owner's own draft never include it.
        case keepApart
        /// Nothing is sent. A plus action opened Chat to compose and the composer is its own to use: empty with no
        /// attachments, or already placed by this hand-off. The words are the start of the message being composed,
        /// visible, and only an explicit Send sends them, and the choice's files join them.
        case holdInComposer(String)
        /// A plus action reached a composer that holds a different draft or attachments, whether a reply runs or not.
        /// Nothing is added to them and nothing is sent: the words, if any, are kept as a request of their own for an
        /// explicit Retry, and the choice still runs, but its files join that request and never the draft. Send or
        /// Steer of that draft can never carry the words or the files, so the two stay separate messages.
        case keepApartWithChoice
    }

    /// True when nothing in the composer belongs to the owner yet: no words and no attachments. Whitespace is not a
    /// draft. This is the one test for taking the composer, so no caller compares words.
    public static func composerIsFree(composerText: String, hasPendingAttachments: Bool) -> Bool {
        !hasPendingAttachments && composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// `choiceUsesComposer` is false for the one plus choice that never touches the composer (live video opens Voice):
    /// it may still run beside another draft, and its words are then kept as a request of their own (`keepApart`).
    /// `earlier` is where this same hand-off stands against the composer it already filled (see `ChatHandoffClaim`):
    /// `.holds` means the composer is still exactly as it left it, so running the hand-off again places and sends its
    /// words once; `.changed` means what is there now is the owner's, so its words are never placed a second time.
    public static func handoffPlacement(
        incoming: String,
        composerText: String,
        hasPendingAttachments: Bool,
        replyRunning: Bool,
        sendsAtOnce: Bool,
        choiceUsesComposer: Bool = true,
        earlier: ChatHandoffClaim.Standing = .none
    ) -> HandoffPlacement {
        let words = incoming.trimmingCharacters(in: .whitespacesAndNewlines)
        if earlier == .changed { return .nothingToPlace }
        let ownsComposer = earlier == .holds
            || composerIsFree(composerText: composerText, hasPendingAttachments: hasPendingAttachments)
        guard sendsAtOnce else {
            if earlier == .holds { return .holdInComposer(composerText) }
            if ownsComposer {
                return words.isEmpty ? .nothingToPlace : .holdInComposer(VoiceTypedHandoff.merge(incoming, into: composerText))
            }
            guard choiceUsesComposer else { return words.isEmpty ? .nothingToPlace : .keepApart }
            return .keepApartWithChoice
        }
        guard !words.isEmpty else { return .nothingToPlace }
        if earlier == .holds { return replyRunning ? .holdInComposer(composerText) : .sendAtOnce }
        guard !replyRunning else { return .keepApart }
        return ownsComposer ? .sendAtOnce : .sendApart
    }

    /// What Retry may send. The server refuses a message without words, so a request kept apart with files and no words
    /// is not sendable: it waits for the owner to add its files to a message of their own. Nothing is sent meanwhile.
    public static func keptRequestIsSendable(text: String) -> Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// How many kept requests wait behind the one Retry would send, so none is invisible. Only the first is shown in
    /// full; the rest come up in order as each is retried or dismissed.
    public static func keptBehindCount(kept: Int, retryIsForKept: Bool) -> Int {
        max(0, kept - (retryIsForKept ? 1 : 0))
    }

    /// What starting a new turn does with a failed request that only Retry still carries.
    public enum FailedRequestFate: Equatable, Sendable {
        /// Its words are not in the composer, so nobody else holds them: it is kept apart, still its own request, and
        /// Retry offers it again after the new turn. Sending the owner's draft never costs a failed hand-off.
        case keepApart
        /// Its words went back into the composer, where the owner holds and may have edited them: the new turn is
        /// that text, so the failed copy is replaced and cannot be sent a second time.
        case replaceWithNewTurn
    }

    public static func failedRequestFate(restoredIntoComposer: Bool) -> FailedRequestFate {
        restoredIntoComposer ? .replaceWithNewTurn : .keepApart
    }

    /// Where a follow-up the server did not take goes back to. The composer is the owner's own place, and it may hold
    /// something newer by now, typed here or arriving from another device, with files. A follow-up that is not the
    /// owner's current draft is never pasted into it, never joined with its words and never given its files: that
    /// would turn two separate messages into one that Send could then send. It goes back into the composer only when
    /// that is free, and is otherwise kept apart as a request of its own that only an explicit Retry sends.
    public static func failedFollowUpPlacement(composerText: String, hasPendingAttachments: Bool) -> ChatFailedRequestPlacement {
        composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !hasPendingAttachments
            ? .backInComposer : .keptApart
    }

    /// Whether a failed `POST /steer` may have stored the message. The backend stores the message first and only then
    /// runs its follow-up work, so an error, a lost response or an unreadable 202 can all follow a stored message.
    /// Only a failure that provably never reached the handler, or that the handler refused before storing, is definite.
    public enum SteerPostFate: Equatable, Sendable {
        /// The request was refused or never left the phone, so nothing was stored.
        case notStored
        /// The request may have reached the handler, so only the stored history can say whether it did.
        case mayHaveBeenStored
    }

    public static func steerPostFate(after error: any Error, posted: Bool) -> SteerPostFate {
        guard posted else { return .notStored }
        if let clientError = error as? JarvisClientError {
            switch clientError {
            case .networkFailure, .timedOut, .serviceUnavailable, .responseDecodingFailure:
                return .mayHaveBeenStored
            case .httpStatus(let status):
                return status >= 500 || status == 408 ? .mayHaveBeenStored : .notStored
            case .signInRequired, .notOwner, .rateLimited, .invalidRequest, .invalidBaseURL, .tokenStoreFailure,
                 .responseEncodingFailure:
                return .notStored
            }
        }
        if let chatError = error as? JarvisChatClientError {
            switch chatError {
            case .invalidResponse, .responseTooLarge, .streamEnded, .reattachTimedOut:
                return .mayHaveBeenStored
            default:
                return .notStored
            }
        }
        return .mayHaveBeenStored
    }

    /// Only an explicit follow-up posts to the steering endpoint, and only into the turn the owner was looking at.
    public static func shouldPostSteer(
        intent: FollowUpIntent,
        visibleTurnMessageID: String?,
        activeTurnMessageID: String?
    ) -> Bool {
        guard intent == .steerRunningTurn, let visibleTurnMessageID else { return false }
        return activeTurnMessageID == visibleTurnMessageID
    }

    public static func shouldRestartAsNextTurn(
        taskCancelled: Bool,
        isSessionValid: Bool,
        currentSessionID: String?,
        expectedSessionID: String,
        isSending: Bool,
        hasActiveSharedPreAckSubmission: Bool,
        originalTurnFailedWithAuthInvalidation: Bool = false
    ) -> Bool {
        canContinue(taskCancelled: taskCancelled, isSessionValid: isSessionValid) &&
            !originalTurnFailedWithAuthInvalidation &&
            currentSessionID == expectedSessionID &&
            !isSending &&
            !hasActiveSharedPreAckSubmission
    }

    public static func shouldRestoreDraftAfterFailure(
        taskCancelled: Bool,
        isSessionValid: Bool,
        error: (any Error)? = nil,
        originalTurnFailedWithAuthInvalidation: Bool = false
    ) -> Bool {
        guard canContinue(taskCancelled: taskCancelled, isSessionValid: isSessionValid),
              !originalTurnFailedWithAuthInvalidation else { return false }
        if let error, isAuthInvalidationError(error) { return false }
        return true
    }
}

extension ChatSteeringContinuationPolicy.FollowUpIntent {
    /// A correction keeps its place in line until the turn it restarts ends. A new request that waits behind the
    /// running turn lets go once its own turn is accepted, so a later correction can reach that turn.
    public var queueKind: ChatSteeringQueueCoordinator.Kind {
        switch self {
        case .steerRunningTurn: .steer
        case .newTurnAfterRunningTurn: .queuedRequest
        }
    }
}

/// Tracks every queued steering task in a FIFO chain so sign-out, 401 session invalidation, or an
/// original-turn auth failure synchronously cancels the entire chain (not only the latest task) and
/// records the actual auth outcome before any waiter resumes.
@MainActor
public final class ChatSteeringQueueCoordinator {
    public enum Kind: Equatable, Sendable {
        /// Waits only for earlier corrections.
        case steer
        /// Waits for everything queued before it, but corrections never wait for it: it only starts a turn after the
        /// running one ends, so a correction typed meanwhile still reaches the turn it was typed for.
        case queuedRequest
    }

    private var activeTasks: [UUID: Task<Void, Never>] = [:]
    private var latestSteer: (id: UUID, task: Task<Void, Never>)?
    private var latestQueuedRequest: (id: UUID, task: Task<Void, Never>)?
    public private(set) var isInvalidated = false
    public private(set) var originalTurnFailedWithAuthInvalidation = false

    public init() {}

    public var activeTaskCount: Int { activeTasks.count }

    @discardableResult
    public func enqueue(
        kind: Kind = .steer,
        _ operation: @escaping @MainActor (_ previous: Task<Void, Never>?) async -> Void
    ) -> Task<Void, Never>? {
        guard !isInvalidated else { return nil }
        let id = UUID()
        let previous: Task<Void, Never>?
        switch kind {
        case .steer:
            previous = latestSteer?.task
        case .queuedRequest:
            previous = Self.joined(latestSteer?.task, latestQueuedRequest?.task)
        }
        let task = Task { @MainActor [weak self] in
            defer {
                if let self {
                    self.activeTasks.removeValue(forKey: id)
                    if self.latestSteer?.id == id { self.latestSteer = nil }
                    if self.latestQueuedRequest?.id == id { self.latestQueuedRequest = nil }
                }
            }
            await operation(previous)
        }
        activeTasks[id] = task
        switch kind {
        case .steer: latestSteer = (id, task)
        case .queuedRequest: latestQueuedRequest = (id, task)
        }
        return task
    }

    private static func joined(_ first: Task<Void, Never>?, _ second: Task<Void, Never>?) -> Task<Void, Never>? {
        switch (first, second) {
        case (nil, nil): return nil
        case (let only?, nil), (nil, let only?): return only
        case (let first?, let second?):
            return Task { @MainActor in
                await first.value
                await second.value
            }
        }
    }

    public func recordAuthInvalidation() {
        originalTurnFailedWithAuthInvalidation = true
        invalidate()
    }

    public func invalidate() {
        isInvalidated = true
        let tasks = Array(activeTasks.values)
        activeTasks.removeAll()
        latestSteer = nil
        latestQueuedRequest = nil
        for task in tasks {
            task.cancel()
        }
    }
}

public enum ChatResumeOutcome: Equatable, Sendable {
    case aborted
    case keptLiveForegroundSend
    case reconciledPending
    case reattachedAndRefreshed
    case refreshed
}

/// Runs foreground resume in deterministic order so a cancelled local observation task (from pre-/post-dispatch
/// lease expiry or accepted-turn detach) always finishes unwinding before checking whether a genuine live foreground
/// send is running. Keeps live foreground sends nonblocking while ensuring recovery adoption, pending-submission
/// reconciliation, and single reattach after delayed unwinds.
@MainActor
public enum ChatResumeCoordinator {
    @discardableResult
    public static func run(
        isSessionValid: @MainActor () -> Bool,
        isObservationSuspended: @MainActor () -> Bool,
        isSending: @MainActor () -> Bool,
        cancelledObservationTask: @MainActor () -> Task<Void, Never>?,
        unwindingObservationTask: @MainActor () -> Task<Void, Never>?,
        waitForSharedPreAckHandoff: @MainActor () async -> Void,
        adoptRecovery: @MainActor () -> Void,
        hasPendingDispatchedSubmission: @MainActor () -> Bool,
        resolvePendingDispatchedSubmission: @MainActor () async -> Void,
        reattachActiveTurn: @MainActor () async -> ChatActiveTurnReattachOutcome,
        refreshHistory: @MainActor (_ liveUpdate: Bool) async -> Void,
        markReadyForHandoffIfEligible: @MainActor () -> Void,
        refreshActivity: @MainActor () async -> Void
    ) async -> ChatResumeOutcome {
        guard !Task.isCancelled, isSessionValid(), !isObservationSuspended() else { return .aborted }

        // Wait for any cancelled local observation task to unwind BEFORE checking the live-send fast path.
        if let pendingTask = cancelledObservationTask() {
            await pendingTask.value
            guard !Task.isCancelled, isSessionValid(), !isObservationSuspended() else { return .aborted }
        }

        // Genuine live foreground turn (.inactive -> .active without .background): stay nonblocking.
        if isSending() {
            await refreshActivity()
            return .keptLiveForegroundSend
        }

        await waitForSharedPreAckHandoff()
        guard !Task.isCancelled, isSessionValid(), !isObservationSuspended() else { return .aborted }

        if let pendingTask = cancelledObservationTask() ?? unwindingObservationTask() {
            await pendingTask.value
            guard !Task.isCancelled, isSessionValid(), !isObservationSuspended() else { return .aborted }
        }

        adoptRecovery()
        guard !Task.isCancelled, isSessionValid(), !isObservationSuspended() else { return .aborted }

        if isSending() {
            await refreshActivity()
            return .keptLiveForegroundSend
        }

        let outcome: ChatResumeOutcome
        if hasPendingDispatchedSubmission() {
            await resolvePendingDispatchedSubmission()
            outcome = .reconciledPending
        } else {
            let reattach = await reattachActiveTurn()
            guard !Task.isCancelled, isSessionValid(), !isObservationSuspended() else { return .aborted }
            await refreshHistory(isSending())
            outcome = reattach == .attached ? .reattachedAndRefreshed : .refreshed
        }

        guard !Task.isCancelled, isSessionValid(), !isObservationSuspended() else { return .aborted }
        markReadyForHandoffIfEligible()
        await refreshActivity()
        return outcome
    }
}

/// Distinguishes temporary in-chat full-screen cover presentations (expanded block or in-chat camera)
/// from true departures off the Chat destination (tab switch, notification jump, quick action, or URL handoff)
/// and from session/epoch invalidation teardown even while still on the Chat destination.
public struct ChatScreenDeparturePolicy: Equatable, Sendable {
    public static func shouldTeardownOnDisappear(
        isPresentingExpandedBlock: Bool,
        isPresentingCamera: Bool,
        isStillOnChatDestination: Bool,
        isSessionInvalidated: Bool = false
    ) -> Bool {
        if isSessionInvalidated { return true }
        guard isStillOnChatDestination else { return true }
        return !(isPresentingExpandedBlock || isPresentingCamera)
    }

    public static func shouldTeardownOnDestinationChange(isStillOnChatDestination: Bool) -> Bool {
        !isStillOnChatDestination
    }

    public static func shouldTeardownOnSessionInvalidation(isSessionInvalidated: Bool) -> Bool {
        isSessionInvalidated
    }
}

public enum ChatActiveTurnReattachOutcome: Equatable, Sendable {
    case attached
    case busy
    case noActiveTurn
    case lookupFailed
}

public struct PendingDispatchedSubmissionDescriptor: Equatable, Sendable {
    public let sessionID: String?
    public let text: String
    public let submittedAttachmentIDs: [String]
    public let priorMessageIDs: Set<String>
    /// The press that posted this request, when it carried an id. Only the server naming that id settles the request.
    public let press: ChatHeldPress?

    public init(
        sessionID: String?,
        text: String,
        submittedAttachmentIDs: [String] = [],
        priorMessageIDs: Set<String>,
        press: ChatHeldPress? = nil
    ) {
        self.sessionID = sessionID
        self.text = text
        self.submittedAttachmentIDs = submittedAttachmentIDs
        self.priorMessageIDs = priorMessageIDs
        self.press = press
    }
}

public enum ChatDispatchedSubmissionReconciliation: Equatable, Sendable {
    /// A running reply is followed and there was no unsent text to protect.
    case reattached
    /// The server named this very press: the active-turn list names it as the opening Send of a running turn, or a stored
    /// message of the history carries its id for the same conversation and turn. This is proof of storage and of nothing
    /// else: the words are in the conversation and must not be sent again, and nothing is said about the reply. The
    /// receipt's `turnID` is set only when the turn it opened is running and can be followed.
    case storedHere(ChatSubmissionReceipt)
    /// A reply is running in this session and is followed, while a request whose answer was lost is still unsettled.
    /// The active-turn list names the press that opened a turn, and this one did not name the lost request's, so it can be
    /// a turn another device started (even with the same words) or the reply to a request an older server stored without
    /// an id. It never settles the request as delivered: the text stays recoverable with its owner and is never sent
    /// again by itself. Nothing stored here claims the words, so this is not `.sameWordsFound`.
    case activeTurnFound
    case deferred
    /// A message with exactly these words, with exactly these files, is stored in this session after the request was
    /// sent, and the server named no press for it. It can be the request whose answer was lost (on a server that does not
    /// echo ids), the same words from another device or a deliberate repeat. It never settles the request as delivered,
    /// with or without a reply: the text stays recoverable with its owner and is never sent again by itself.
    case sameWordsFound(userMessageID: String)
    case unknown
    case absent

    /// The notice for text that went back to its owner because only matching words were found.
    public static func sameWordsCopyKey(placement: ChatFailedRequestPlacement) -> JarvisChatLocalizationKey {
        switch placement {
        case .backInComposer: .sendSameWords
        case .keptApart: .sendSameWordsApart
        }
    }

    /// The notice for text that went back to its owner because a reply is running and nothing says whose it is.
    public static func activeTurnCopyKey(placement: ChatFailedRequestPlacement) -> JarvisChatLocalizationKey {
        switch placement {
        case .backInComposer: .sendActiveReply
        case .keptApart: .sendActiveReplyApart
        }
    }
}

/// Shared async reconciliation seam used by `JarvisChatModel` after an ambiguous post-dispatch transport drop.
/// A request that carried a press id is looked for by that id first: in the active-turn list (the opening Send of a
/// running turn) and in the session history (the stored message), and only the server naming the id settles it as
/// `.storedHere`. Otherwise the reply that is running is followed and the request stays with its owner; with nothing
/// running, the session history is paged via `sessionId` + `before` without replacing the unified timeline. Failed
/// reads, missing positive correlation, or exhausting the page bound before reaching `priorMessageIDs` all yield
/// `.unknown` so pending recovery stays intact without auto-resubmission. A stored message with the same words is only
/// ever `.sameWordsFound`: without the press's id it never settles the request as delivered.
public enum ChatDispatchedSubmissionReconciler {
    @MainActor
    public static func reconcile(
        pending: PendingDispatchedSubmissionDescriptor?,
        fallbackSessionID: String?,
        maxPages: Int = 10,
        isSending: @MainActor () -> Bool,
        isSuspended: @MainActor () -> Bool,
        listActiveTurns: (@MainActor () async -> [ActiveChatTurn]?)? = nil,
        reattachActiveTurn: @MainActor (_ targetSessionID: String?) async -> ChatActiveTurnReattachOutcome,
        fetchSessionHistoryPage: @MainActor (_ sessionID: String, _ before: String?) async -> ChatHistoryPage?
    ) async -> ChatDispatchedSubmissionReconciliation {
        guard !isSuspended() else { return .deferred }
        let targetSessionID = pending?.sessionID ?? fallbackSessionID
        let press = pending?.press
        // The server naming the press is the only proof, and the running turn it opened is then exactly the one to follow.
        if let press, let listActiveTurns {
            let turns = await listActiveTurns()
            guard !Task.isCancelled, !isSuspended() else { return .deferred }
            if let turns, let receipt = press.proof(in: turns) { return .storedHere(receipt) }
        }
        let outcome = await reattachActiveTurn(targetSessionID)
        guard !Task.isCancelled, !isSuspended() else { return .deferred }
        // Following a reply never proves it answers this request: only an unsent request needs to stay recoverable.
        let followed: ChatDispatchedSubmissionReconciliation = pending == nil ? .reattached : .activeTurnFound
        let followsReply: Bool
        switch outcome {
        case .attached:
            followsReply = true
        case .busy:
            guard isSending() else { return .deferred }
            followsReply = true
        case .lookupFailed:
            return .unknown
        case .noActiveTurn:
            followsReply = isSending()
        }
        if followsReply {
            return await provenWhileFollowing(
                press: press, pending: pending, sessionID: targetSessionID, maxPages: maxPages, followed: followed,
                isSuspended: isSuspended, fetchSessionHistoryPage: fetchSessionHistoryPage
            )
        }
        guard let pending, let sessionID = targetSessionID, !sessionID.isEmpty else {
            return .unknown
        }

        let pageLimit = max(1, maxPages)
        var accumulatedIDs = Set<String>()
        var accumulatedMessages: [ChatHistoryMessage] = []
        var cursor: String?
        var seenCursors = Set<String>()

        for _ in 0..<pageLimit {
            guard !Task.isCancelled, !isSuspended() else { return .deferred }
            guard let page = await fetchSessionHistoryPage(sessionID, cursor) else {
                return .unknown
            }
            guard !Task.isCancelled, !isSuspended() else { return .deferred }
            if let receipt = press?.proof(in: page) { return .storedHere(receipt) }
            for message in page.messages where accumulatedIDs.insert(message.id).inserted {
                accumulatedMessages.append(message)
            }
            let combined = ChatHistoryPage(messages: accumulatedMessages, nextCursor: page.nextCursor)
            switch combined.dispatchedSubmissionStatus(
                sessionID: sessionID,
                submittedText: pending.text,
                submittedAttachmentIDs: pending.submittedAttachmentIDs,
                priorMessageIDs: pending.priorMessageIDs
            ) {
            case .confirmedComplete(let messageID), .acceptedWithoutReply(let messageID):
                return .sameWordsFound(userMessageID: messageID)
            case .absent:
                return .absent
            case .unknown:
                guard let nextCursor = page.nextCursor,
                      !nextCursor.isEmpty,
                      seenCursors.insert(nextCursor).inserted else {
                    return .unknown
                }
                cursor = nextCursor
            }
        }
        return .unknown
    }

    /// A reply is being followed. When the lost request carried an id, the history is read for that id too, because the
    /// running reply may be another device's while this press's message is already stored behind it. Reading never
    /// resends anything, and a history that cannot be read or does not name the press leaves the result as it was.
    @MainActor
    private static func provenWhileFollowing(
        press: ChatHeldPress?,
        pending: PendingDispatchedSubmissionDescriptor?,
        sessionID: String?,
        maxPages: Int,
        followed: ChatDispatchedSubmissionReconciliation,
        isSuspended: @MainActor () -> Bool,
        fetchSessionHistoryPage: @MainActor (_ sessionID: String, _ before: String?) async -> ChatHistoryPage?
    ) async -> ChatDispatchedSubmissionReconciliation {
        guard let press, let pending, let sessionID, !sessionID.isEmpty else { return followed }
        var cursor: String?
        var seenCursors = Set<String>()
        for _ in 0..<max(1, maxPages) {
            guard let page = await fetchSessionHistoryPage(sessionID, cursor) else { return followed }
            guard !Task.isCancelled, !isSuspended() else { return .deferred }
            if let receipt = press.proof(in: page) { return .storedHere(receipt) }
            // Everything older than the request's own predecessors was stored before it was sent.
            let reachedPast = page.messages.contains { pending.priorMessageIDs.contains($0.id) }
            guard !reachedPast, let next = page.nextCursor, !next.isEmpty, seenCursors.insert(next).inserted else {
                return followed
            }
            cursor = next
        }
        return followed
    }
}

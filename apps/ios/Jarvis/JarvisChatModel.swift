import Foundation
import JarvisCore
import SwiftUI
import UIKit

struct JarvisChatRow: Identifiable, Equatable {
    let id: String
    let sessionID: String
    let channel: ConversationChannel
    let role: ConversationRole
    var text: String
    let at: String
    let order: ChatTranscript.Order
    var interrupted: Bool
    var toolCalls: [ChatHistoryToolCall]
    let attachments: [ChatHistoryAttachment]
    var previewData: [String: Data] = [:]
    /// Generated content that belongs to this reply; it is saved with the reply and never refetched.
    var blocks: [ChatBlock] = []

    init(_ message: ChatHistoryMessage) {
        id = message.id
        sessionID = message.sessionId
        channel = message.channel
        role = message.role
        text = message.text
        at = message.at
        order = .init(id: message.id, at: message.at)
        interrupted = message.interrupted
        toolCalls = message.toolCalls
        attachments = message.attachments.filter { !Self.isLiveFrame($0) }
        blocks = message.blocks
    }

    /// Frames from older live sessions were stored as attachments; they are never shown in the history.
    private static func isLiveFrame(_ attachment: ChatHistoryAttachment) -> Bool {
        attachment.name == "Screen.jpg" || attachment.name == "Video.jpg"
    }

    init(id: String, role: ConversationRole, text: String, at: String, pending: [PendingChatAttachment] = []) {
        self.id = id
        sessionID = "local"
        channel = .chat
        self.role = role
        self.text = text
        self.at = at
        order = .init(id: id, at: at)
        interrupted = false
        toolCalls = []
        attachments = pending.map {
            ChatHistoryAttachment(id: $0.id.uuidString, name: $0.name, contentType: $0.contentType, size: $0.data.count)
        }
        previewData = Dictionary(uniqueKeysWithValues: pending.map { ($0.id.uuidString, $0.data) })
    }

    init(_ message: ChatMessage, attachments: [ChatHistoryAttachment] = []) {
        id = message.id
        sessionID = message.sessionId
        channel = .chat
        role = message.role
        text = message.text
        at = message.at
        order = .init(id: message.id, at: message.at)
        interrupted = false
        toolCalls = []
        self.attachments = attachments
        blocks = message.blocks
    }
}

struct RenderedChatRow: Identifiable {
    let message: JarvisChatRow
    let replyTools: [ChatHistoryToolCall]
    let unansweredTools: [ChatHistoryToolCall]

    var id: String { message.id }
}

/// One intentional notification jump; a repeated tap for the same message gets a new revision.
struct JarvisChatFocusRequest: Equatable {
    let revision: Int
    let messageID: String
}

/// Keeps the reader's row steady when older unified history pages are prepended above it.
struct JarvisChatPrependAnchor: Equatable {
    let revision: Int
    let messageID: String
}

/// A live screen-share or camera frame sent with a turn. It reaches the model as labelled live input, not a file.
struct PendingVisualFrame {
    let source: VoiceScreenSource
    let jpeg: Data
}

struct PendingChatAttachment: Identifiable {
    let id: UUID
    let name: String
    let contentType: String
    let data: Data

    init(name: String, contentType: String, data: Data) {
        id = UUID()
        self.name = name
        self.contentType = contentType
        self.data = data
    }

    var upload: ChatAttachmentUpload {
        ChatAttachmentUpload(fileName: name, contentType: contentType, data: data)
    }
}

/// Session-scoped handoff memory owned above `JarvisChatScreen` so switching tabs or backgrounding while on another
/// destination never loses an acknowledged turn, orphans an unacknowledged submission, or leaks across account changes.
@MainActor
final class JarvisChatTurnRecoveryStore {
    private(set) var rememberedTurn: ActiveChatTurn?
    private(set) var hasPendingSubmissionRecovery = false
    private(set) var pendingSubmissionSessionID: String?
    private var inFlightSubmissionID: UUID?
    private var inFlightSubmissionTask: Task<Void, Never>?

    func remember(_ turn: ActiveChatTurn) {
        rememberedTurn = turn
        hasPendingSubmissionRecovery = false
        pendingSubmissionSessionID = nil
    }

    func clearRememberedTurn(matching turn: ActiveChatTurn? = nil) {
        guard turn == nil || rememberedTurn == turn else { return }
        rememberedTurn = nil
    }

    func markPendingSubmissionRecovery(sessionID: String?) {
        hasPendingSubmissionRecovery = true
        pendingSubmissionSessionID = sessionID
    }

    func clearPendingSubmissionRecovery() {
        hasPendingSubmissionRecovery = false
        pendingSubmissionSessionID = nil
    }

    func beginInFlightSubmission(id: UUID, task: Task<Void, Never>) {
        inFlightSubmissionID = id
        inFlightSubmissionTask = task
    }

    func endInFlightSubmission(id: UUID) {
        guard inFlightSubmissionID == id else { return }
        inFlightSubmissionID = nil
        inFlightSubmissionTask = nil
    }

    func waitForInFlightSubmission() async {
        await inFlightSubmissionTask?.value
    }

    func reset() {
        inFlightSubmissionTask?.cancel()
        inFlightSubmissionID = nil
        inFlightSubmissionTask = nil
        rememberedTurn = nil
        hasPendingSubmissionRecovery = false
        pendingSubmissionSessionID = nil
    }
}

@MainActor
final class JarvisChatModel: ObservableObject {
    @Published private(set) var messages: [JarvisChatRow] = []
    private(set) var renderedRows: [RenderedChatRow] = []
    private(set) var latestHistoryRevision = 0
    let composerDraft = ChatComposerDraft()
    private(set) lazy var sharedDraft: JarvisSharedChatDraft? = {
        guard !fixtureMode, let client else { return nil }
        return JarvisSharedChatDraft(client: client, editor: composerDraft)
    }()
    @Published var pendingAttachments: [PendingChatAttachment] = []
    @Published var isLoading = true
    @Published private(set) var isReadyForHandoff = false
    @Published var isLoadingOlder = false
    @Published var isSending = false
    @Published private(set) var canCancel = false
    private var optimisticMessageID: String?
    private var steeringWrite: Task<Void, Never>?
    private var thinkingPhrase = ""
    @Published var isCancelling = false
    @Published var resolvingConfirmationDecisions = [String: ConfirmationDecision]()
    /// Blocks whose data table is open. Held here, not in the block view, so it survives the list recycling the
    /// view when it scrolls away and the reply being replaced by its stored copy.
    @Published var expandedBlockDataIDs = Set<String>()
    @Published var dismissingActivityIDs = Set<String>()
    @Published var dismissingBackgroundTaskIDs = Set<String>()
    @Published var historyError: String?
    @Published var actionError: String?
    @Published private(set) var turnNotice: String?
    private var unconfirmedTurnID: String?
    @Published private(set) var replyFocusRequest: JarvisChatFocusRequest?
    @Published private(set) var prependAnchor: JarvisChatPrependAnchor?
    var replyTargetMessageID: String? { replyFocusRequest?.messageID }
    /// Retry keeps what was sent, including its attachments.
    @Published private(set) var failedTurn: FailedTurn?

    struct FailedTurn {
        let text: String
        let attachments: [PendingChatAttachment]
        let visualFrame: PendingVisualFrame?
        var restoredDraftRevision: UUID?
    }
    @Published var statusLine: String?
    @Published var streamingText = ""
    @Published private(set) var acknowledgment: String?
    @Published private(set) var progressUpdates: [String] = []
    @Published private(set) var turnStartedAt: Date?
    @Published private(set) var isReconnecting = false
    @Published private var toolActivities: [ChatToolActivity] = []
    private var turnMessageIDs = Set<String>()
    private var observedMemoryWriteIDs = Set<String>()

    var liveTools: [ChatToolActivity] { toolActivities.filter { turnMessageIDs.contains($0.messageId) } }
    @Published var nowFeed: JarvisNowFeed?
    @Published private(set) var backgroundTasks: [BackgroundTaskRecord] = []
    @Published var activityError: String?
    @Published var activityMessage: String?
    private let client: JarvisChatClient?
    private let nowClient: JarvisNowFeedClient?
    private let updatesClient: JarvisWorkspaceClient?
    private let factoryClient: JarvisFactoryClient?
    private let watchClient: VisionWatchClient?
    private var liveStreamTask: Task<Void, Never>?
    private var historyPaging = ChatHistoryPagingState()
    private var historyCoordinator = ChatHistoryLoadCoordinator()
    private var olderLoadTask: Task<ChatHistoryPage, any Error>?
    private var replyFocusRevision = 0
    private var prependAnchorRevision = 0
    private var replyTarget: JarvisReplyNotificationTarget?
    private var retryReplyTarget: JarvisReplyNotificationTarget?
    private var sessionID: String?
    private var activeMessageID: String? { lifecycle.activeMessageID }
    private var turnAcceptance: AsyncStream<String>.Continuation?
    private var acceptedTurnID: Task<String?, Never>?
    private var uploadedAttachmentIDs: [UUID: String] = [:]
    private var sentTurnAttachments: [ChatHistoryAttachment] = []
    private let photoLoader = JarvisChatPhotoLoader()
    private var locallyResolvedConfirmationIDs = Set<String>()
    private let turnRecovery: JarvisChatTurnRecoveryStore?
    private var lifecycle = ChatTurnObservationCoordinator()
    private var sendTask: Task<Void, Never>?
    private var resumeTask: Task<Void, Never>?
    private var sendHandoffTaskID: UIBackgroundTaskIdentifier = .invalid
    private var stopBackgroundTaskID: UIBackgroundTaskIdentifier = .invalid
    private var didLoad = false
    private var fixtureTurnUsed = false
    private var activityRefreshID = UUID()
    let fixtureMode: Bool
    let startupError: String?

    private func chatCopy(_ key: JarvisChatLocalizationKey) -> String {
        JarvisChatLocalization.string(key, language: appLanguage)
    }

    private var appLanguage: JarvisAppLanguage { .en }

    init(
        client: JarvisClient?,
        fixtureMode: Bool = false,
        startupError: String? = nil,
        replyTarget: JarvisReplyNotificationTarget? = nil,
        turnRecovery: JarvisChatTurnRecoveryStore? = nil
    ) {
        self.client = client.map { JarvisChatClient(client: $0) }
        nowClient = client.map { JarvisNowFeedClient(client: $0) }
        updatesClient = client.map { JarvisWorkspaceClient(client: $0) }
        factoryClient = client.map { JarvisFactoryClient(client: $0) }
        watchClient = client.map { VisionWatchClient(client: $0) }
        if let client { JarvisFactoryLiveActivityController.configure(client: client) }
        self.fixtureMode = fixtureMode
        self.startupError = startupError
        self.replyTarget = replyTarget
        self.turnRecovery = turnRecovery
        adoptSharedTurnRecovery()
        if fixtureMode && JarvisChatPhotoFixture.isEnabled {
            pendingAttachments = JarvisChatPhotoFixture.pending
            composerDraft.value.replace(with: "Synthetic photo draft")
        }
    }

    var canSend: Bool {
        composerDraft.hasMessage && !fixtureTurnUnavailable
    }

    var fixtureTurnUnavailable: Bool { fixtureMode && !JarvisChatFeedbackFixtureTransport.isEnabled && fixtureTurnUsed }
    var hasOlderMessages: Bool { historyPaging.nextCursor != nil }

    var shouldShowNowBar: Bool {
        !backgroundPresentation.isEmpty || nowFeed.map {
            !$0.running.isEmpty || !$0.items.isEmpty
        } == true
    }

    var backgroundPresentation: BackgroundTaskPresentation {
        BackgroundTaskPresentation(tasks: backgroundTasks)
    }

    var needsYouCount: Int {
        guard let nowFeed else { return backgroundPresentation.needsYouCount }
        return nowFeed.confirmations.count
            + backgroundPresentation.needsYouCount
            + nowFeed.items.filter {
            $0.category == .attention || $0.category == .credential || $0.category == .alert
        }.count
    }

    var nowTitle: String {
        if let task = nowFeed?.running.first {
            return task.activity.isEmpty ? task.title : task.activity
        }
        if let task = backgroundTasks.first(where: { $0.status == .running }) {
            return task.detail ?? task.title
        }
        return nowFeed?.items.first?.title ?? "Background activity"
    }

    @discardableResult
    func load() async -> Bool {
        guard !didLoad else { return false }
        didLoad = true
        guard let client else {
            historyError = startupError ?? "Chat is unavailable."
            isLoading = false
            isReadyForHandoff = true
            return false
        }

        let generation = beginHistoryLoad()
        isLoading = messages.isEmpty
        var completedHistoryLoad = false
        let initialReplyTarget = replyTarget
        defer {
            let cleanup = historyCoordinator.finishPrimaryLoad(generation, completed: completedHistoryLoad)
            if cleanup.clearLoading {
                isLoading = false
            }
            if cleanup.markReadyForHandoff {
                isReadyForHandoff = true
            }
            if cleanup.allowInitialLoadRetry {
                didLoad = false
                if replyTarget == nil, let initialReplyTarget {
                    replyTarget = initialReplyTarget
                }
            }
        }
        if let target = replyTarget {
            replyTarget = nil
            await loadReplyTarget(target, generation: generation)
            completedHistoryLoad = !Task.isCancelled && historyCoordinator.isCurrentGeneration(generation)
        } else {
            do {
                let page = try await client.history()
                guard !Task.isCancelled, historyCoordinator.isCurrentGeneration(generation) else { return false }
                apply(page, replacing: true)
                historyPaging.replaceHistory(nextCursor: page.nextCursor)
                historyError = nil
                completedHistoryLoad = true
            } catch {
                guard !Task.isCancelled, historyCoordinator.isCurrentGeneration(generation) else { return false }
                historyError = message(for: error)
                completedHistoryLoad = true
            }
        }
        guard completedHistoryLoad, historyCoordinator.isCurrentGeneration(generation) else { return false }
        endPrimaryHistoryLoad(generation)
        isLoading = false
        isReadyForHandoff = true
        await turnRecovery?.waitForInFlightSubmission()
        guard !Task.isCancelled, historyCoordinator.isCurrentGeneration(generation) else { return false }
        adoptSharedTurnRecovery()
        let hadPendingRecovery = consumePendingSubmissionRecovery()
        await reattachActiveTurnIfNeeded()
        if hadPendingRecovery && !lifecycle.isSending {
            _ = await refreshHistory(.afterTurn)
        }
        await refreshActivity()
        return historyCoordinator.isCurrentGeneration(generation)
    }

    private static var piWarmThrottle = PiWarmThrottle()

    /// Primes the PI conversation at most once per throttle interval per app run.
    /// Fire and forget: a failure stays silent here and the next PI send reports the honest error.
    func warmPiIfNeeded() {
        guard !fixtureMode, let client, Self.piWarmThrottle.shouldWarm() else { return }
        Task { _ = try? await client.piWarm() }
    }

    func retryHistory() async {
        guard let client else { return }
        let generation = beginHistoryLoad()
        isLoading = true
        historyError = nil
        defer {
            endPrimaryHistoryLoad(generation)
            if historyCoordinator.isCurrentGeneration(generation) { isLoading = false }
        }
        if let target = retryReplyTarget {
            await loadReplyTarget(target, generation: generation)
            return
        }
        do {
            let page = try await client.history()
            guard !Task.isCancelled, historyCoordinator.isCurrentGeneration(generation) else { return }
            apply(page, replacing: true)
            historyPaging.replaceHistory(nextCursor: page.nextCursor)
        } catch {
            guard !Task.isCancelled, historyCoordinator.isCurrentGeneration(generation) else { return }
            historyError = message(for: error)
        }
    }

    func loadOlder() async {
        guard let client,
              let cursor = historyPaging.nextCursor,
              !isLoading,
              let token = historyCoordinator.beginOlderLoad(cursor: cursor) else { return }
        let anchorID = messages.first?.id
        isLoadingOlder = true
        let task = Task { [client] in
            try await client.history(before: cursor)
        }
        olderLoadTask = task
        defer {
            if historyCoordinator.activeOlderLoad == token {
                olderLoadTask = nil
            }
            historyCoordinator.endOlderLoad(token)
            isLoadingOlder = historyCoordinator.isLoadingOlder
        }
        do {
            let page = try await withTaskCancellationHandler {
                try await task.value
            } onCancel: {
                task.cancel()
            }
            guard !Task.isCancelled, historyCoordinator.canApplyOlderLoad(token) else { return }
            apply(page, replacing: false, older: true)
            historyPaging.appendOlderPage(nextCursor: page.nextCursor)
            if let anchorID, messages.first?.id != anchorID {
                prependAnchorRevision += 1
                prependAnchor = JarvisChatPrependAnchor(revision: prependAnchorRevision, messageID: anchorID)
            }
        } catch {
            guard !Task.isCancelled, historyCoordinator.canApplyOlderLoad(token) else { return }
            actionError = message(for: error)
        }
    }

    @discardableResult
    func openReplyTarget(_ target: JarvisReplyNotificationTarget) async -> Bool {
        let generation = beginHistoryLoad()
        replyTarget = nil
        didLoad = true
        isLoading = messages.isEmpty
        var completedAttempt = false
        defer {
            let cleanup = historyCoordinator.finishPrimaryLoad(generation, completed: completedAttempt)
            if cleanup.clearLoading {
                isLoading = false
            }
            if cleanup.markReadyForHandoff {
                isReadyForHandoff = true
            }
            if cleanup.allowInitialLoadRetry, !isReadyForHandoff {
                didLoad = false
                if replyTarget == nil {
                    replyTarget = target
                }
            }
        }
        guard client != nil else {
            await loadReplyTarget(target, generation: generation)
            isReadyForHandoff = true
            return false
        }
        await loadReplyTarget(target, generation: generation)
        guard !Task.isCancelled, historyCoordinator.isCurrentGeneration(generation) else { return false }
        completedAttempt = true
        return true
    }

    func openProactiveContext() async {
        replyTarget = nil
        retryReplyTarget = nil
        replyFocusRequest = nil
        if !didLoad {
            await load()
            return
        }
        let generation = beginHistoryLoad()
        isLoading = messages.isEmpty
        if messages.isEmpty { historyError = nil }
        var completedRefresh = false
        defer {
            let cleanup = historyCoordinator.finishPrimaryLoad(generation, completed: completedRefresh)
            if cleanup.clearLoading { isLoading = false }
            if cleanup.markReadyForHandoff { isReadyForHandoff = true }
            if cleanup.allowInitialLoadRetry, !isReadyForHandoff {
                didLoad = false
            }
        }
        await refreshHistory(.normal, supersedingGeneration: generation)
        guard !Task.isCancelled, historyCoordinator.isCurrentGeneration(generation) else { return }
        completedRefresh = true
        endPrimaryHistoryLoad(generation)
        isLoading = false
        isReadyForHandoff = true
        await refreshActivity()
    }

    private func beginHistoryLoad() -> Int {
        olderLoadTask?.cancel()
        olderLoadTask = nil
        let generation = historyCoordinator.beginPrimaryLoad()
        isLoadingOlder = historyCoordinator.isLoadingOlder
        return generation
    }

    private func endPrimaryHistoryLoad(_ generation: Int) {
        historyCoordinator.endPrimaryLoad(generation)
    }

    private func loadReplyTarget(_ target: JarvisReplyNotificationTarget, generation: Int) async {
        guard let client else {
            if messages.isEmpty {
                retryReplyTarget = target
                historyError = startupError ?? "Chat is unavailable."
            }
            actionError = "Chat is open, but Jarvis could not load this exact reply."
            return
        }
        historyError = nil
        actionError = nil
        let existingServerIDs = messages.filter { $0.sessionID != "local" }.map(\.id)
        do {
            let resolution = try await ChatHistoryPagingState.loadReplyTarget(
                targetMessageID: target.messageID,
                existingServerIDs: existingServerIDs,
                initialPaging: historyPaging,
                fetchPage: { limit, before in
                    // Always query the unified multi-session timeline so tapping a reply or proactive push never
                    // isolates Chat to one session or loses Load earlier messages.
                    try await client.history(limit: limit, before: before)
                },
                applyPage: { page, replacing, older, updatedPaging in
                    guard !Task.isCancelled, self.historyCoordinator.isCurrentGeneration(generation) else { return false }
                    self.apply(page, replacing: replacing, older: older)
                    self.historyPaging = updatedPaging
                    return true
                }
            )
            guard !Task.isCancelled, historyCoordinator.isCurrentGeneration(generation) else { return }
            switch resolution {
            case .found:
                retryReplyTarget = nil
                replyFocusRevision += 1
                replyFocusRequest = JarvisChatFocusRequest(revision: replyFocusRevision, messageID: target.messageID)
                historyError = nil
                actionError = nil
            case .missing:
                retryReplyTarget = nil
                replyFocusRequest = nil
                actionError = "Chat is open, but the exact reply is no longer available in this conversation."
            case .superseded:
                return
            }
        } catch {
            guard !Task.isCancelled, historyCoordinator.isCurrentGeneration(generation) else { return }
            let mappedError: any Error = (error as? ChatHistoryPagingError) == .repeatedCursor
                ? JarvisChatClientError.invalidResponse
                : error
            if messages.isEmpty {
                retryReplyTarget = target
                historyError = message(for: mappedError)
            } else {
                retryReplyTarget = nil
            }
            actionError = "Chat is open, but Jarvis could not load this exact reply."
        }
    }

    func addAttachment(name: String, contentType: String, data: Data) {
        guard pendingAttachments.count < ChatAttachmentLimits.maximumCount else {
            actionError = chatCopy(.errTooMany)
            return
        }
        guard !data.isEmpty, data.count <= ChatAttachmentLimits.maximumFileBytes else {
            actionError = "Each attachment must be 20 MB or smaller."
            return
        }
        if contentType.hasPrefix("image/"), data.count > ChatAttachmentLimits.maximumImageBytes {
            actionError = "Images must be 10 MB or smaller."
            return
        }
        pendingAttachments.append(PendingChatAttachment(
            name: name,
            contentType: contentType,
            data: data
        ))
        actionError = nil
    }

    func removeAttachment(_ attachment: PendingChatAttachment) {
        pendingAttachments.removeAll { $0.id == attachment.id }
        uploadedAttachmentIDs[attachment.id] = nil
    }

    func attachmentImageData(_ attachment: ChatHistoryAttachment) async throws -> Data {
        if fixtureMode && JarvisChatPhotoFixture.isEnabled {
            return try JarvisChatPhotoFixture.imageData(id: attachment.id)
        }
        guard let client else { throw JarvisClientError.invalidRequest }
        let url = try await client.attachmentURL(id: attachment.id)
        try Task.checkCancellation()
        return try await photoLoader.data(from: url)
    }

    /// Creates the chat session on demand so a live stream can start before the first message.
    private func liveSessionID() async -> String? {
        if let sessionID { return sessionID }
        guard let client, !fixtureMode,
              let session = try? await client.createSession() else { return nil }
        if sessionID == nil {
            sessionID = session.id
        }
        return sessionID
    }

    /// Keeps sending sampled frames of a live screen share or camera while it lasts, so Jarvis receives a
    /// continuous stream and `watch_for` has a real source. Rate and size are bounded by `LiveFrameStreamer`.
    func startLiveStream(source: VoiceScreenSource, capture: @escaping @Sendable () async -> Data?) {
        stopLiveStream()
        guard let watchClient, !fixtureMode else { return }
        liveStreamTask = Task { [weak self] in
            guard let sessionID = await self?.liveSessionID(), !Task.isCancelled else { return }
            let feedId = UUID().uuidString
            await LiveFrameStreamer(
                source: source,
                capture: capture,
                post: { try await watchClient.post(sessionId: sessionID, source: source, jpeg: $0, feedId: feedId) }
            ).run()
            await Task { await watchClient.stop(sessionId: sessionID, source: source, feedId: feedId) }.value
        }
    }

    func stopLiveStream() {
        liveStreamTask?.cancel()
        liveStreamTask = nil
    }

    func send(visualFrame: PendingVisualFrame? = nil) {
        guard canSend else { return }
        if isSending {
            steer()
            return
        }
        let submission = sharedDraft?.beginSubmission()
        let text = composerDraft.value.consume()
        startTurn(text: text, attachments: pendingAttachments, visualFrame: visualFrame,
                  draftRevision: composerDraft.value.revision, submission: submission)
    }

    /// Retry consumes the restored text, but leaves a different draft alone.
    func retryFailedTurn() {
        guard let turn = failedTurn, !isSending else { return }
        var draftRevision: UUID?
        var submission: JarvisSharedChatDraft.Submission?
        if let restoredDraftRevision = turn.restoredDraftRevision,
           composerDraft.value.revision == restoredDraftRevision, composerDraft.value.text == turn.text {
            submission = sharedDraft?.beginSubmission()
            _ = composerDraft.value.consume()
            draftRevision = composerDraft.value.revision
        }
        startTurn(text: turn.text, attachments: turn.attachments, visualFrame: turn.visualFrame, draftRevision: draftRevision, submission: submission)
    }

    private func startTurn(
        text: String,
        attachments: [PendingChatAttachment],
        visualFrame: PendingVisualFrame?,
        draftRevision: UUID?,
        submission: JarvisSharedChatDraft.Submission? = nil
    ) {
        replyTarget = nil
        retryReplyTarget = nil
        replyFocusRequest = nil
        resumeTask?.cancel()
        resumeTask = nil
        if fixtureMode { fixtureTurnUsed = true }
        let token = lifecycle.beginSubmission(sessionID: sessionID)
        turnRecovery?.clearRememberedTurn()
        turnRecovery?.clearPendingSubmissionRecovery()
        syncLifecyclePublishedState()
        turnStartedAt = Date()
        progressUpdates = []
        isCancelling = false
        actionError = nil
        dismissTurnNotice()
        failedTurn = nil
        streamingText = ""
        acknowledgment = nil
        isReconnecting = false
        toolActivities = []
        turnMessageIDs = []
        sentTurnAttachments = []
        let submittedIDs = Set(attachments.map(\.id))
        pendingAttachments.removeAll { submittedIDs.contains($0.id) }
        thinkingPhrase = ChatThinkingPhrase.phrase(
            forRequest: text,
            hasImage: visualFrame != nil || attachments.contains { $0.contentType.hasPrefix("image/") },
            language: appLanguage
        )
        statusLine = thinkingPhrase
        let optimisticID = "local-\(UUID().uuidString)"
        optimisticMessageID = optimisticID
        addOrReplace(JarvisChatRow(
            id: optimisticID,
            role: .dan,
            text: text,
            at: ISO8601DateFormatter().string(from: Date()),
            pending: attachments
        ))
        let acceptance = AsyncStream<String>.makeStream()
        turnAcceptance = acceptance.continuation
        acceptedTurnID = Task {
            for await id in acceptance.stream { return id }
            return nil
        }
        beginSendHandoffBackgroundTask()
        let submissionRegistrationID = UUID()
        let recovery = turnRecovery
        let task = Task {
            defer {
                recovery?.endInFlightSubmission(id: submissionRegistrationID)
            }
            await self.sendTurn(
                token: token,
                text: text,
                attachments: attachments,
                visualFrame: visualFrame,
                draftRevision: draftRevision,
                submission: submission
            )
        }
        recovery?.beginInFlightSubmission(id: submissionRegistrationID, task: task)
        sendTask = task
    }

    /// The composer stays active while Jarvis answers: a follow-up joins the running turn instead of waiting for it.
    private func steer() {
        guard let client else {
            actionError = JarvisChatLocalization.string(.followUpUnavailable, language: appLanguage)
            return
        }
        let submission = sharedDraft?.beginSubmission()
        let text = composerDraft.value.consume()
        let followUpID = "local-\(UUID().uuidString)"
        addOrReplace(JarvisChatRow(
            id: followUpID, role: .dan, text: text, at: ISO8601DateFormatter().string(from: Date())
        ))
        let previous = steeringWrite
        let originalTurn = sendTask
        let accepted = acceptedTurnID
        let knownRoot = activeMessageID
        steeringWrite = Task {
            await previous?.value
            var transferred = false
            defer { if !transferred { sharedDraft?.finish(submission, acceptedRevision: nil) } }
            do {
                let rootID: String?
                if let knownRoot { rootID = knownRoot } else { rootID = await accepted?.value }
                guard let rootID, let sessionID else { throw JarvisChatClientError.streamEnded }
                let revision = await sharedDraft?.revision(for: submission)
                if activeMessageID == rootID, let saved = try await client.steerTurn(sessionId: sessionID, text: text, turnId: rootID, draftRevision: revision) {
                    sharedDraft?.finish(submission, acceptedRevision: revision)
                    turnMessageIDs.insert(saved.id)
                    removeMessages(ids: [followUpID])
                    addOrReplace(JarvisChatRow(saved))
                    return
                }
                // A definite refusal at the end of the stream means the server never saved this text.
                // Submit it as the next message in the same conversation once the original reply settles.
                await originalTurn?.value
                if self.sessionID == sessionID && !isSending {
                    removeMessages(ids: [followUpID])
                    transferred = true
                    startTurn(text: text, attachments: [], visualFrame: nil, draftRevision: nil, submission: submission)
                    await sendTask?.value
                    return
                }
                actionError = JarvisChatLocalization.string(.followUpUnavailable, language: appLanguage)
            } catch {
                actionError = message(for: error)
            }
            removeMessages(ids: [followUpID])
            let draft = composerDraft.value.text
            composerDraft.value.replace(with: draft.isEmpty ? text : text + "\n" + draft)
        }
    }

    func cancel() async {
        guard let client, let sessionID, let activeMessageID, !isCancelling else { return }
        isCancelling = true
        beginStopBackgroundTask()
        defer { endStopBackgroundTask() }
        do {
            // A stop can race a saved reply. Only the stream decides which actually happened.
            if try await client.cancelTurn(sessionId: sessionID, messageId: activeMessageID) { return }
        } catch {
            // Losing the stop request does not fail the reply.
        }
        guard self.activeMessageID == activeMessageID else { return }
        isCancelling = false
        turnNotice = chatCopy(.turnStopUnconfirmed)
    }

    func dismissTurnNotice() {
        unconfirmedTurnID = nil
        turnNotice = nil
    }

    func refreshActivity() async {
        if fixtureMode && !JarvisChatFeedbackFixtureTransport.isEnabled, nowFeed != nil { return }
        guard let nowClient else {
            activityError = startupError ?? chatCopy(.activityUnavailableMessage)
            return
        }
        let requestID = UUID()
        activityRefreshID = requestID
        async let feedError = refreshNowFeed(nowClient, requestID: requestID)
        async let jobsError = refreshBackgroundTasks(nowClient, requestID: requestID)
        let errors = await (feedError, jobsError)
        guard !Task.isCancelled, activityRefreshID == requestID else { return }
        activityError = errors.0 ?? errors.1
        await JarvisFactoryLiveActivityController.synchronize(
            nowFeed?.running ?? [], backgroundTasks: backgroundTasks,
            factoryClient: factoryClient, language: appLanguage
        )
        guard !Task.isCancelled, activityRefreshID == requestID else { return }
        await JarvisApprovalNotificationCoordinator.shared.synchronize(
            nowFeed?.confirmations ?? [], language: appLanguage
        )
        consumeLockScreenApprovalResult()
    }

    private func refreshNowFeed(_ client: JarvisNowFeedClient, requestID: UUID) async -> String? {
        do {
            let feed = try await client.load()
            guard !Task.isCancelled, activityRefreshID == requestID else { return nil }
            replaceNowFeed(feed)
            return nil
        } catch {
            guard !Task.isCancelled, activityRefreshID == requestID else { return nil }
            activityError = message(for: error)
            return activityError
        }
    }

    private func refreshBackgroundTasks(_ client: JarvisNowFeedClient, requestID: UUID) async -> String? {
        do {
            let tasks = try await client.backgroundTasks()
            guard !Task.isCancelled, activityRefreshID == requestID else { return nil }
            backgroundTasks = tasks
            return nil
        } catch {
            guard !Task.isCancelled, activityRefreshID == requestID else { return nil }
            activityError = message(for: error)
            return activityError
        }
    }

    func resumeIfSuspended() async {
        guard didLoad else { return }
        adoptSharedTurnRecovery()
        guard lifecycle.isObservationSuspended || lifecycle.needsRecoveryOnResume else { return }
        await resume()
    }

    func resume() async {
        guard !fixtureMode || JarvisChatFeedbackFixtureTransport.isEnabled else { return }
        resumeTask?.cancel()
        lifecycle.resumeObservation()
        let task = Task { [weak self] in
            guard let self else { return }
            await self.performResume()
        }
        resumeTask = task
        await task.value
    }

    private func performResume() async {
        await turnRecovery?.waitForInFlightSubmission()
        guard !Task.isCancelled, !lifecycle.isObservationSuspended else { return }
        adoptSharedTurnRecovery()
        // Wait for a cancelled local observation task to finish unwinding before starting a replacement reattach.
        if let pendingTask = sendTask, pendingTask.isCancelled {
            await pendingTask.value
        } else if let pendingTask = sendTask, !lifecycle.isSending {
            await pendingTask.value
        }
        guard !Task.isCancelled, !lifecycle.isObservationSuspended else { return }
        if lifecycle.isSending {
            // Already actively observing a live turn (for example .inactive -> .active without .background).
            await refreshActivity()
            return
        }
        _ = consumePendingSubmissionRecovery()
        await reattachActiveTurnIfNeeded()
        guard !Task.isCancelled, !lifecycle.isObservationSuspended else { return }
        // Avoid racing a normal history replacement against an active reattach replay; reattach refreshes history
        // after completion, while voice updates can still arrive via .liveUpdate.
        _ = await refreshHistory(lifecycle.isSending ? .liveUpdate : .normal)
        guard !Task.isCancelled, !lifecycle.isObservationSuspended else { return }
        await refreshActivity()
    }

    func suspendObservation() {
        resumeTask?.cancel()
        resumeTask = nil
        switch lifecycle.suspendObservation() {
        case .none:
            break
        case .cancelLocalObservation(let turn):
            turnRecovery?.remember(turn)
            sendTask?.cancel()
        case .waitForServerAcknowledgement:
            // Leave the original submission alone briefly until the server acknowledges it with `event: user`;
            // once `event: user` arrives, `consume` immediately ends the handoff task and detaches local observation.
            break
        }
    }

    private func adoptSharedTurnRecovery() {
        guard let turnRecovery else { return }
        lifecycle.adoptSharedRecovery(
            rememberedTurn: turnRecovery.rememberedTurn,
            pendingSubmissionRecovery: turnRecovery.hasPendingSubmissionRecovery,
            pendingSubmissionSessionID: turnRecovery.pendingSubmissionSessionID
        )
    }

    private func consumePendingSubmissionRecovery() -> Bool {
        guard lifecycle.pendingSubmissionRecovery else { return false }
        lifecycle.clearPendingSubmissionRecovery()
        turnRecovery?.clearPendingSubmissionRecovery()
        return true
    }

    private func syncLifecyclePublishedState() {
        let sending = lifecycle.isSending
        if isSending != sending { isSending = sending }
        let cancelAvailable = lifecycle.activeMessageID != nil
        if canCancel != cancelAvailable { canCancel = cancelAvailable }
    }

    private func beginSendHandoffBackgroundTask() {
        endSendHandoffBackgroundTask()
        sendHandoffTaskID = UIApplication.shared.beginBackgroundTask(withName: "jarvis.chat.send.handoff") { [weak self] in
            Task { @MainActor in
                self?.handleSendHandoffExpiration()
            }
        }
    }

    private func endSendHandoffBackgroundTask() {
        guard sendHandoffTaskID != .invalid else { return }
        let taskID = sendHandoffTaskID
        sendHandoffTaskID = .invalid
        UIApplication.shared.endBackgroundTask(taskID)
    }

    private func handleSendHandoffExpiration() {
        if lifecycle.isSending && lifecycle.activeTurn == nil {
            _ = lifecycle.suspendObservation()
            sendTask?.cancel()
        }
        endSendHandoffBackgroundTask()
    }

    private func beginStopBackgroundTask() {
        endStopBackgroundTask()
        stopBackgroundTaskID = UIApplication.shared.beginBackgroundTask(withName: "jarvis.chat.stop") { [weak self] in
            Task { @MainActor in
                self?.endStopBackgroundTask()
            }
        }
    }

    private func endStopBackgroundTask() {
        guard stopBackgroundTaskID != .invalid else { return }
        let taskID = stopBackgroundTaskID
        stopBackgroundTaskID = .invalid
        UIApplication.shared.endBackgroundTask(taskID)
    }

    func watchActivity() async {
        guard !fixtureMode || JarvisChatFeedbackFixtureTransport.isEnabled else { return }
        guard let updatesClient else { return }
        let (refreshes, refresh) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        async let reload: Void = watchLiveRefreshes(refreshes)
        do {
            for try await event in updatesClient.events() {
                try Task.checkCancellation()
                switch event {
                case .chatToolActivity(let tool):
                    observePersonalMemoryWrite(tool)
                    guard isSending, tool.source == "chat" else { continue }
                    recordToolActivity(tool)
                case .pendingConfirmationsChanged, .activityChanged, .factoryBoardChanged:
                    refresh.yield(())
                case .workspaceReady:
                    refresh.yield(())
                    await reattachActiveTurnIfNeeded()
                default:
                    break
                }
            }
        } catch is CancellationError {
        } catch {
            if !Task.isCancelled && nowFeed == nil {
                activityError = message(for: error)
            }
        }
        refresh.finish()
        await reload
    }

    private func watchLiveRefreshes(_ refreshes: AsyncStream<Void>) async {
        for await _ in refreshes {
            guard !Task.isCancelled else { return }
            // One read per batch; keep a trailing invalidation if anything changed during it.
            async let history: Void = refreshHistory(.liveUpdate)
            await refreshActivity()
            await history
            do { try await Task.sleep(for: .milliseconds(400)) } catch { return }
        }
    }

    func dismissActivity(_ item: NowFeedActivityItem) async {
        guard !fixtureMode, let nowClient, !dismissingActivityIDs.contains(item.id) else { return }
        dismissingActivityIDs.insert(item.id)
        activityMessage = nil
        defer { dismissingActivityIDs.remove(item.id) }
        do {
            try await nowClient.dismissActivity(id: item.id)
            activityMessage = chatCopy(.activityDismissed)
            nowFeed = try await nowClient.load()
            activityError = nil
        } catch {
            activityError = message(for: error)
        }
    }

    /// Dismisses every item of a group one after another (the backend has one dismiss route per item), then
    /// reloads once. An item that is already gone counts as dismissed; any other error stops the run and is shown.
    func dismissActivities(_ items: [NowFeedActivityItem]) async {
        guard !fixtureMode, let nowClient else { return }
        let pending = items.filter { !dismissingActivityIDs.contains($0.id) }
        guard !pending.isEmpty else { return }
        activityMessage = nil
        dismissingActivityIDs.formUnion(pending.map(\.id))
        defer { dismissingActivityIDs.subtract(pending.map(\.id)) }
        do {
            for item in pending {
                do {
                    try await nowClient.dismissActivity(id: item.id)
                } catch JarvisNowFeedClientError.activityUnavailable {
                    continue
                }
            }
            activityMessage = chatCopy(.activityDismissed)
            activityError = nil
        } catch {
            activityError = message(for: error)
        }
        if let feed = try? await nowClient.load() { nowFeed = feed }
    }

    func dismissBackgroundTask(_ task: BackgroundTaskRecord) async {
        guard !fixtureMode, let nowClient, !dismissingBackgroundTaskIDs.contains(task.id) else { return }
        dismissingBackgroundTaskIDs.insert(task.id)
        activityMessage = nil
        defer { dismissingBackgroundTaskIDs.remove(task.id) }
        do {
            try await nowClient.dismissBackgroundTask(id: task.id)
            backgroundTasks.removeAll { $0.id == task.id }
            activityError = nil
        } catch JarvisNowFeedClientError.activityUnavailable {
            backgroundTasks.removeAll { $0.id == task.id }
        } catch {
            activityError = message(for: error)
        }
    }

    func resolve(_ confirmation: PendingConfirmation, decision: ConfirmationDecision) async {
        guard !fixtureMode, let nowClient,
              resolvingConfirmationDecisions[confirmation.id] == nil else { return }
        resolvingConfirmationDecisions[confirmation.id] = decision
        activityMessage = nil
        defer { resolvingConfirmationDecisions.removeValue(forKey: confirmation.id) }
        do {
            try await nowClient.resolveConfirmation(id: confirmation.id, decision: decision)
            await JarvisAppCache.invalidate(.notifications)
            locallyResolvedConfirmationIDs.insert(confirmation.id)
            let result: JarvisApprovalLocalizationKey = decision == .approve ? .recorded : .declinedInApp
            activityMessage = JarvisApprovalLocalization.string(result, language: appLanguage)
            activityError = nil
            await JarvisApprovalNotificationCoordinator.shared.dismissNotification(
                confirmationID: confirmation.id
            )
            do {
                replaceNowFeed(try await nowClient.load())
            } catch {
                activityError = message(for: error)
            }
        } catch {
            activityError = JarvisApprovalLocalization.string(.resolutionFailed, language: appLanguage)
        }
    }

    private func replaceNowFeed(_ feed: JarvisNowFeed) {
        nowFeed = feed
        let currentIDs = Set(feed.confirmations.map(\.id))
        locallyResolvedConfirmationIDs.formIntersection(currentIDs)
    }

    func isResolving(_ confirmation: PendingConfirmation, decision: ConfirmationDecision) -> Bool {
        resolvingConfirmationDecisions[confirmation.id] == decision
    }

    func isResolving(_ confirmation: PendingConfirmation) -> Bool {
        resolvingConfirmationDecisions[confirmation.id] != nil
    }

    private func consumeLockScreenApprovalResult() {
        guard let result = UserDefaults.standard.string(
            forKey: JarvisApprovalNotificationCoordinator.actionResultKey
        ) else { return }
        let key: JarvisApprovalLocalizationKey
        switch result {
        case ConfirmationDecision.approve.rawValue: key = .approvedFromLockScreen
        case ConfirmationDecision.reject.rawValue: key = .declinedFromLockScreen
        default: key = .actionFailed
        }
        activityMessage = JarvisApprovalLocalization.string(
            key,
            language: .default
        )
        UserDefaults.standard.removeObject(
            forKey: JarvisApprovalNotificationCoordinator.actionResultKey
        )
    }

    private func sendTurn(
        token: ChatTurnObservationCoordinator.ObservationToken,
        text: String,
        attachments: [PendingChatAttachment],
        visualFrame: PendingVisualFrame?,
        draftRevision: UUID?,
        submission: JarvisSharedChatDraft.Submission?
    ) async {
        defer {
            endSendHandoffBackgroundTask()
            sharedDraft?.finish(submission, acceptedRevision: nil)
            sentTurnAttachments = []
            finishObservingTurn(token: token)
        }
        let retry = FailedTurn(text: text, attachments: attachments, visualFrame: visualFrame)
        guard let client else {
            discardOptimisticMessage()
            await handleSubmissionFailure(
                JarvisClientError.serviceUnavailable,
                token: token,
                retry: retry,
                draftRevision: draftRevision
            )
            actionError = startupError ?? "Chat is unavailable."
            return
        }

        var priorServerMessageIDs = Set(messages.filter { $0.sessionID != "local" }.map(\.id))
        do {
            var attachmentIDs: [String] = []
            if !attachments.isEmpty { statusLine = JarvisChatLocalization.string(.thinkingAttachments, language: appLanguage) }
            for attachment in attachments {
                if let uploaded = uploadedAttachmentIDs[attachment.id] {
                    attachmentIDs.append(uploaded)
                } else {
                    let descriptor = try await client.uploadAttachment(attachment.upload)
                    uploadedAttachmentIDs[attachment.id] = descriptor.id
                    attachmentIDs.append(descriptor.id)
                }
            }
            sentTurnAttachments = zip(attachments, attachmentIDs).map { attachment, id in
                ChatHistoryAttachment(
                    id: id, name: attachment.name, contentType: attachment.contentType, size: attachment.data.count
                )
            }
            if sessionID == nil {
                statusLine = thinkingPhrase
                let session = try await client.createSession()
                sessionID = session.id
            }
            statusLine = thinkingPhrase
            guard let sessionID else { throw JarvisClientError.invalidRequest }
            var visualContext: ChatVisualContext?
            if let visualFrame {
                visualContext = try await client.uploadVisualFrame(
                    sessionId: sessionID, source: visualFrame.source, jpeg: visualFrame.jpeg, question: text
                )
            }
            let revision = await sharedDraft?.revision(for: submission)
            priorServerMessageIDs = Set(messages.filter { $0.sessionID != "local" }.map(\.id))
            lifecycle.markSubmissionDispatched(sessionID: sessionID, token: token)
            let events = try await client.sendTurn(
                sessionId: sessionID,
                text: text,
                attachmentIds: attachmentIDs,
                visualContext: visualContext,
                draftRevision: revision
            )
            try await consume(events, token: token, submittedAttachments: attachments) {
                self.sharedDraft?.finish(submission, acceptedRevision: revision)
            }
            discardOptimisticMessage()
            finishObservingTurn(token: token)
            // The reply is already on screen from the stream, so a history refresh that fails now is not the turn failing.
            _ = await refreshHistory(.afterTurn)
        } catch {
            discardOptimisticMessage()
            await handleSubmissionFailure(
                error,
                token: token,
                retry: retry,
                draftRevision: draftRevision,
                priorServerMessageIDs: priorServerMessageIDs
            )
        }
    }

    private func discardOptimisticMessage() {
        guard let id = optimisticMessageID else { return }
        optimisticMessageID = nil
        removeMessages(ids: [id])
    }

    private func reattach(_ turn: ActiveChatTurn, token: ChatTurnObservationCoordinator.ObservationToken) async {
        defer { finishObservingTurn(token: token) }
        guard let client else { return }
        do {
            try await consume(client.reattachTurn(sessionId: turn.sessionId, messageId: turn.messageId), token: token)
            finishObservingTurn(token: token)
            _ = await refreshHistory(.afterTurn)
        } catch {
            await handleReattachFailure(error, token: token)
        }
    }

    private func finishObservingTurn(token: ChatTurnObservationCoordinator.ObservationToken) {
        guard lifecycle.finishObservation(token: token) else { return }
        turnAcceptance?.finish()
        turnAcceptance = nil
        acceptedTurnID = nil
        statusLine = nil
        isCancelling = false
        isReconnecting = false
        sendTask = nil
        syncLifecyclePublishedState()
    }

    private func handleSubmissionFailure(
        _ error: any Error,
        token: ChatTurnObservationCoordinator.ObservationToken,
        retry: FailedTurn,
        draftRevision: UUID?,
        priorServerMessageIDs: Set<String> = []
    ) async {
        endSendHandoffBackgroundTask()
        let action = lifecycle.recordSubmissionFailure(
            error: error,
            taskCancelled: Task.isCancelled,
            token: token
        )
        finishObservingTurn(token: token)
        guard action != .ignore else { return }
        acknowledgment = nil
        progressUpdates = []
        switch action {
        case .ignore:
            break
        case .detached:
            streamingText = ""
            if let remembered = lifecycle.rememberedTurn {
                turnRecovery?.remember(remembered)
            }
        case .stopped:
            turnRecovery?.clearRememberedTurn()
            turnNotice = (error as? JarvisChatClientError)?.serverFailure?.message ?? chatCopy(.turnStopped)
        case .failedAfterAcceptance:
            turnRecovery?.clearRememberedTurn()
            dismissTurnNotice()
            actionError = message(for: error)
        case .deferRecoveryUntilActive(let sessionID):
            streamingText = ""
            turnRecovery?.markPendingSubmissionRecovery(sessionID: sessionID)
        case .verifyDispatchedSubmission(let sessionID):
            streamingText = ""
            turnRecovery?.markPendingSubmissionRecovery(sessionID: sessionID)
            await resolveAmbiguousDispatchedSubmission(priorServerMessageIDs: priorServerMessageIDs)
        case .failedBeforeAcceptance:
            var failed = retry
            if let draftRevision, pendingAttachments.isEmpty,
               composerDraft.value.restore(retry.text, revision: draftRevision) {
                pendingAttachments = retry.attachments
                failed.restoredDraftRevision = draftRevision
            }
            dismissTurnNotice()
            actionError = message(for: error)
            failedTurn = failed
        case .verifyHistory(let turn):
            streamingText = ""
            turnRecovery?.clearRememberedTurn(matching: turn)
            await resolveUnconfirmedTurn(turn, shouldDiscoverActive: false)
        }
    }

    /// Reconciles an ambiguous transport drop after `POST /turns` was dispatched without ever replaying the POST.
    private func resolveAmbiguousDispatchedSubmission(priorServerMessageIDs: Set<String>) async {
        guard !lifecycle.isObservationSuspended else { return }
        await reattachActiveTurnIfNeeded()
        guard !Task.isCancelled, !lifecycle.isObservationSuspended else { return }
        if lifecycle.isSending {
            turnRecovery?.clearPendingSubmissionRecovery()
            return
        }
        let page = await refreshHistory(.afterTurn)
        guard !Task.isCancelled, !lifecycle.isObservationSuspended else { return }
        _ = consumePendingSubmissionRecovery()
        if let page, page.messages.contains(where: { !priorServerMessageIDs.contains($0.id) }) {
            dismissTurnNotice()
            return
        }
        turnNotice = chatCopy(.turnUnconfirmed)
    }

    private func handleReattachFailure(
        _ error: any Error,
        token: ChatTurnObservationCoordinator.ObservationToken
    ) async {
        let action = lifecycle.recordReattachFailure(
            error: error,
            taskCancelled: Task.isCancelled,
            token: token
        )
        finishObservingTurn(token: token)
        guard action != .ignore else { return }
        acknowledgment = nil
        progressUpdates = []
        switch action {
        case .ignore:
            break
        case .detached:
            streamingText = ""
            if let remembered = lifecycle.rememberedTurn {
                turnRecovery?.remember(remembered)
            }
        case .stopped:
            turnRecovery?.clearRememberedTurn()
            turnNotice = (error as? JarvisChatClientError)?.serverFailure?.message ?? chatCopy(.turnStopped)
        case .failed:
            turnRecovery?.clearRememberedTurn()
            dismissTurnNotice()
            actionError = message(for: error)
        case .verifyHistory(let turn, let shouldDiscoverActive):
            streamingText = ""
            turnRecovery?.clearRememberedTurn(matching: turn)
            await resolveUnconfirmedTurn(turn, shouldDiscoverActive: shouldDiscoverActive)
        }
    }

    private func resolveUnconfirmedTurn(_ turn: ActiveChatTurn, shouldDiscoverActive: Bool) async {
        if await refreshHistoryConfirmingTurn(turn.messageId) {
            dismissTurnNotice()
            return
        }
        if shouldDiscoverActive && !lifecycle.isObservationSuspended {
            await reattachActiveTurnIfNeeded()
            if lifecycle.isSending {
                return
            }
        }
        unconfirmedTurnID = turn.messageId
        turnNotice = chatCopy(.turnUnconfirmed)
    }

    private func refreshHistoryConfirmingTurn(_ turnID: String) async -> Bool {
        if let page = await refreshHistory(.afterTurn) {
            return page.confirmsReply(toTurn: turnID)
        }
        guard let client, !Task.isCancelled else { return false }
        guard let page = try? await client.history() else { return false }
        if page.confirmsReply(toTurn: turnID) {
            apply(page, replacing: false, voiceOnly: false)
            return true
        }
        return false
    }

    private func reattachActiveTurnIfNeeded() async {
        guard let client else { return }
        adoptSharedTurnRecovery()
        let candidate = lifecycle.beginActiveTurnLookup()
        guard candidate != .none else { return }
        defer { lifecycle.endActiveTurnLookup() }
        do {
            let turn: ActiveChatTurn?
            switch candidate {
            case .none:
                return
            case .remembered(let remembered):
                // The server replays this exact reply even if it finished while the app was away.
                turn = remembered
            case .discoverActive(let excluded):
                let active = try await client.listActiveTurns()
                turn = ActiveChatTurnSelection.select(
                    turns: active,
                    forSessionID: sessionID,
                    excluding: excluded
                )
            }
            guard let turn, !Task.isCancelled, let token = lifecycle.beginReattach(turn: turn) else { return }
            turnRecovery?.remember(turn)
            sessionID = turn.sessionId
            turnMessageIDs = [turn.messageId]
            toolActivities = []
            turnStartedAt = nil
            streamingText = ""
            acknowledgment = nil
            progressUpdates = []
            isCancelling = false
            isReconnecting = false
            syncLifecyclePublishedState()
            dismissTurnNotice()
            statusLine = JarvisChatLocalization.string(.thinkingReconnecting, language: appLanguage)
            sendTask = Task { await self.reattach(turn, token: token) }
            actionError = nil
        } catch {
            if !Task.isCancelled && !lifecycle.isObservationSuspended {
                actionError = message(for: error)
            }
        }
    }

    private func recordToolActivity(_ tool: ChatToolActivity) {
        if let index = toolActivities.firstIndex(where: { $0.id == tool.id }) {
            if toolActivities[index].outcome == nil || tool.outcome != nil { toolActivities[index] = tool }
        } else {
            toolActivities.append(tool)
            if toolActivities.count > 128 { toolActivities.removeFirst() }
        }
    }

    private func observePersonalMemoryWrite(_ tool: ChatToolActivity) {
        guard tool.changesPersonalMemory, observedMemoryWriteIDs.insert(tool.id).inserted else { return }
        if observedMemoryWriteIDs.count > 256 {
            observedMemoryWriteIDs.remove(observedMemoryWriteIDs.first!)
        }
        Task {
            await JarvisAppCache.invalidateAll(.settings)
            NotificationCenter.default.post(name: .jarvisMemoryChanged, object: nil)
        }
    }

    private func consume(
        _ events: AsyncThrowingStream<ChatEvent, any Error>,
        token: ChatTurnObservationCoordinator.ObservationToken,
        submittedAttachments: [PendingChatAttachment] = [],
        onAccepted: (() -> Void)? = nil
    ) async throws {
        for try await event in events {
            try Task.checkCancellation()
            guard lifecycle.activeToken == token else { throw CancellationError() }
            switch event {
            case .connectionState(let state):
                isReconnecting = state == .reconnecting
            case .user(let message):
                endSendHandoffBackgroundTask()
                onAccepted?()
                if turnStartedAt == nil { turnStartedAt = ChatWorkProgress.startDate(message.at) ?? Date() }
                let wasUnaccepted = lifecycle.activeTurn == nil
                let ackTurn = ActiveChatTurn(sessionId: message.sessionId, messageId: message.id)
                let ackAction = lifecycle.recordUserAcknowledgement(turn: ackTurn, token: token)
                guard ackAction != .ignore else { throw CancellationError() }
                let rootTurn: ActiveChatTurn
                switch ackAction {
                case .ignore:
                    throw CancellationError()
                case .continueObserving(let accepted), .detachImmediately(let accepted):
                    rootTurn = accepted
                }
                turnRecovery?.remember(rootTurn)
                turnMessageIDs.insert(message.id)
                if wasUnaccepted {
                    turnAcceptance?.yield(rootTurn.messageId)
                    turnAcceptance?.finish()
                    for attachment in submittedAttachments { uploadedAttachmentIDs.removeValue(forKey: attachment.id) }
                }
                syncLifecyclePublishedState()
                sessionID = message.sessionId
                discardOptimisticMessage()
                let isRootMessage = rootTurn.messageId == message.id
                let attachments = isRootMessage && !sentTurnAttachments.isEmpty
                    ? sentTurnAttachments
                    : messages.first(where: { $0.id == message.id })?.attachments ?? []
                var row = JarvisChatRow(message, attachments: attachments)
                if isRootMessage {
                    row.previewData = Dictionary(uniqueKeysWithValues: zip(attachments, submittedAttachments).map { ($0.0.id, $0.1.data) })
                }
                addOrReplace(row)
                if case .detachImmediately = ackAction {
                    throw CancellationError()
                }
            case .delta(let text):
                streamingText += text
            case .acknowledgment(let text):
                acknowledgment = text
                streamingText = ChatWorkProgress.removingUpdate(text, from: streamingText)
            case .commentary(let text):
                progressUpdates.append(text)
                streamingText = ChatWorkProgress.removingUpdate(text, from: streamingText)
            case .interrupted(let message):
                var row = JarvisChatRow(message)
                row.interrupted = true
                addOrReplace(row)
                streamingText = ""
                // Preserve interim updates across steering within the same turn.
                // An interrupted round can continue with a steering message on the same turn.
            case .continued(let message):
                addOrReplace(JarvisChatRow(message))
                streamingText = ""
            case .superseded:
                streamingText = ""
            case .done(let message):
                addOrReplace(JarvisChatRow(message))
                if let completedTurn = lifecycle.activeTurn {
                    turnRecovery?.clearRememberedTurn(matching: completedTurn)
                }
                _ = lifecycle.recordTurnCompleted(token: token)
                syncLifecyclePublishedState()
                streamingText = ""
                statusLine = nil
                acknowledgment = nil
                progressUpdates = []
                isReconnecting = false
                dismissTurnNotice()
                return
            case .toolActivity(let tool):
                observePersonalMemoryWrite(tool)
                recordToolActivity(tool)
            case .progress(let progress):
                statusLine = JarvisChatLocalization.string(
                    progress.phase == .tools ? .turnWorking : .turnWriting, language: appLanguage
                )
            case .error(let failure):
                throw JarvisChatClientError.serverEvent(code: failure.code, message: failure.message)
            case .foodInvitation, .unknown:
                break
            }
        }
        try Task.checkCancellation()
        throw JarvisChatClientError.streamEnded
    }

    @discardableResult
    private func refreshHistory(
        _ refresh: ChatTranscript.Refresh = .normal,
        supersedingGeneration: Int? = nil
    ) async -> ChatHistoryPage? {
        guard let client else {
            if supersedingGeneration != nil, messages.isEmpty {
                historyError = startupError ?? "Chat is unavailable."
            }
            return nil
        }
        let generation: Int
        if let supersedingGeneration {
            generation = supersedingGeneration
        } else {
            guard !isLoading, let passiveGeneration = historyCoordinator.beginPassiveRefreshGeneration() else { return nil }
            generation = passiveGeneration
        }
        do {
            let page = try await client.history()
            let canApply = supersedingGeneration != nil
                ? historyCoordinator.isCurrentGeneration(generation)
                : historyCoordinator.canApplyPassiveRefresh(generation: generation)
            guard !Task.isCancelled, canApply else { return nil }
            // The typed stream owns its optimistic rows until it finishes. Voice can still add new rows.
            let voiceOnly = refresh == .liveUpdate && isSending
            let existingServerIDs = messages.filter { $0.sessionID != "local" }.map(\.id)
            let canReplace = !voiceOnly && optimisticMessageID == nil
            let overlaps = ChatHistoryPagingState.latestPageOverlaps(
                incomingIDs: page.messages.map(\.id),
                incomingNextCursor: page.nextCursor,
                existingServerIDs: existingServerIDs
            )
            if canReplace && !overlaps {
                if supersedingGeneration == nil,
                   historyCoordinator.invalidateOlderLoadForReplacement(generation: generation) {
                    olderLoadTask?.cancel()
                    olderLoadTask = nil
                    isLoadingOlder = historyCoordinator.isLoadingOlder
                }
                apply(page, replacing: true, voiceOnly: false)
                historyPaging.replaceHistory(nextCursor: page.nextCursor)
            } else {
                apply(page, replacing: false, voiceOnly: voiceOnly)
                if !voiceOnly {
                    historyPaging.refreshLatestPage(nextCursor: page.nextCursor)
                }
            }
            if !voiceOnly {
                historyError = nil
            }
            return page
        } catch {
            let canApply = supersedingGeneration != nil
                ? historyCoordinator.isCurrentGeneration(generation)
                : historyCoordinator.canApplyPassiveRefresh(generation: generation)
            guard !Task.isCancelled, canApply,
                  let notice = refresh.failureNotice(message(for: error)) else { return nil }
            if supersedingGeneration != nil, messages.isEmpty {
                historyError = notice
            } else {
                actionError = notice
            }
            return nil
        }
    }

    private func apply(_ page: ChatHistoryPage, replacing: Bool, older: Bool = false, voiceOnly: Bool = false) {
        let incoming = page.messages
            .filter { $0.channel == .voice || (!voiceOnly && $0.channel == .chat) }
            .map(JarvisChatRow.init)
        if replacing {
            setMessages(ChatTranscript.merging(incoming, into: [], by: \.order) ?? [])
        } else if let merged = ChatTranscript.merging(incoming, into: messages, by: \.order) {
            setMessages(merged, latestChanged: !older)
        }
        if let confirmed = lifecycle.reconcileHistoryConfirmation(page: page) {
            turnRecovery?.clearRememberedTurn(matching: confirmed)
        }
        if let unconfirmedTurnID, page.confirmsReply(toTurn: unconfirmedTurnID) {
            dismissTurnNotice()
        }
        // One visible conversation, with transport-specific session IDs kept
        // separate so a typed reply never targets an ended voice session.
        if let latest = incoming.last(where: { $0.channel == .chat }),
           latest.id == messages.last(where: { $0.channel == .chat })?.id {
            sessionID = latest.sessionID
        }
    }

    private func addOrReplace(_ message: JarvisChatRow) {
        if let merged = ChatTranscript.merging([message], into: messages, by: \.order) {
            setMessages(merged)
        }
    }

    private func removeMessages(ids: Set<String>) {
        let remaining = messages.filter { !ids.contains($0.id) }
        if remaining.count != messages.count { setMessages(remaining) }
    }

    private func setMessages(_ values: [JarvisChatRow], latestChanged: Bool = true) {
        let placement = ChatToolPlacement(messages: values.map {
            .init(id: $0.id, sessionID: $0.sessionID, channel: $0.channel, role: $0.role,
                  tools: $0.toolCalls, interrupted: $0.interrupted)
        })
        renderedRows = values.map { message in
            RenderedChatRow(message: message, replyTools: placement.replies[message.id] ?? [],
                            unansweredTools: placement.unanswered[message.id] ?? [])
        }
        if latestChanged { latestHistoryRevision += 1 }
        messages = values
    }

    private func message(for error: any Error) -> String {
        // A failed turn carries the server's own plain message (what failed, and that an action may have completed); show it instead of the
        // generic turn text. Every error the server sends for a turn is one fixed sentence from the shared table, with or without a code,
        // so the iPhone reads what the web reads.
        if let text = (error as? JarvisChatClientError)?.serverFailure?.message {
            return text
        }
        return standardMessage(for: error)
    }

    private func standardMessage(for error: any Error) -> String {
        if let error = error as? JarvisClientError {
            switch error {
            case .signInRequired: chatCopy(.errSignIn)
            case .notOwner: chatCopy(.errNotOwner)
            case .rateLimited: chatCopy(.errRateLimited)
            case .serviceUnavailable: chatCopy(.errUnavailable)
            case .networkFailure: chatCopy(.errOffline)
            case .timedOut: chatCopy(.errTimedOut)
            default: chatCopy(.errGeneric)
            }
        } else if let error = error as? JarvisChatClientError {
            switch error {
            case .invalidUpload: chatCopy(.errInvalidUpload)
            case .tooManyAttachments: chatCopy(.errTooMany)
            case .invalidTextLength: chatCopy(.errTextLength)
            case .turnNotFound: chatCopy(.errTurnNotFound)
            case .reattachTimedOut: chatCopy(.errReattach)
            default: chatCopy(.errTurn)
            }
        } else if let error = error as? JarvisNowFeedClientError,
                  error == .activityUnavailable {
            chatCopy(.errActivityGone)
        } else if let error = error as? JarvisApprovalsClientError,
                  error == .confirmationUnavailable {
            chatCopy(.errConfirmationGone)
        } else {
            chatCopy(.errLoad)
        }
    }
}

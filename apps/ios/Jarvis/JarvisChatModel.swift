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
    var sourceTurnID: String?
    var replyToTurnID: String?
    var interrupted: Bool
    var isLiveSpeech = false
    var toolCalls: [ChatHistoryToolCall]
    let attachments: [ChatHistoryAttachment]
    var previewData: [String: Data] = [:]
    /// Generated content that belongs to this reply; it is saved with the reply and never refetched.
    var blocks: [ChatBlock] = []
    /// Optional server-verified links from a Jarvis reply block to a native interactive surface (#2588).
    var nativeResults: [ChatNativeResult] = []
    /// The live stream saw this reply's turn confirm a calendar write; History's stored tools replace it (#2876).
    var confirmedCalendarWrite = false
    /// The Home message this question was sent about, known only on the iPhone that sent it: History stores none.
    var homeQuote: String?

    init(_ message: ChatHistoryMessage) {
        id = message.id
        sessionID = message.sessionId
        channel = message.channel
        role = message.role
        text = message.text
        at = message.at
        order = .init(id: message.id, at: message.at)
        sourceTurnID = message.sourceTurnId
        replyToTurnID = message.replyToTurnId
        interrupted = message.interrupted
        isLiveSpeech = message.liveSpeech
        toolCalls = message.toolCalls
        attachments = message.attachments.filter { !Self.isLiveFrame($0) }
        blocks = message.blocks
        nativeResults = message.nativeResults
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
        sourceTurnID = message.sourceTurnId
        replyToTurnID = message.replyToTurnId
        interrupted = false
        toolCalls = []
        self.attachments = attachments
        blocks = message.blocks
        nativeResults = message.nativeResults
    }

    func nativeResult(for block: ChatBlock) -> ChatNativeResult? {
        guard role == .jarvis, ChatNativeResult.isEligibleTargetBlock(block) else { return nil }
        guard let blockUUID = UUID(uuidString: block.id) else { return nil }
        let matchingBlocks = blocks.filter { UUID(uuidString: $0.id) == blockUUID }
        guard matchingBlocks.count == 1 else { return nil }
        let matchingResults = nativeResults.filter { UUID(uuidString: $0.blockId) == blockUUID }
        guard matchingResults.count == 1 else { return nil }
        return matchingResults.first
    }
}

struct RenderedChatRow: Identifiable {
    let message: JarvisChatRow
    let replyTools: [ChatHistoryToolCall]
    let unansweredTools: [ChatHistoryToolCall]
    let saidAloud: Bool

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
    /// The unique id of the broadcast the frame came from (`ScreenShareSession.shareID`). Nil for a frame that no share owns.
    let share: String?

    init(source: VoiceScreenSource, jpeg: Data, share: String? = nil) {
        self.source = source
        self.jpeg = jpeg
        self.share = share
    }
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

/// Preserves an unacknowledged post-dispatch turn (or a definitely-undispatched retry after pre-dispatch handoff
/// cancellation) across tab switches, backgrounding, or transient drops without ever auto-reposting a dispatched
/// turn or clobbering a newer draft.
struct PendingDispatchedSubmission {
    let sessionID: String?
    let text: String
    let attachments: [PendingChatAttachment]
    let uploadedAttachmentIDs: [String]
    let visualFrame: PendingVisualFrame?
    let draftRevision: UUID?
    let priorServerMessageIDs: Set<String>
    var failureMessage: String?
    /// The press this request belongs to, once any post has carried its id. A retry of this same held request sends
    /// that id again, so the server can say it already stored it instead of storing it twice.
    var press: ChatHeldPress?
    /// The typed Voice press this request came from, when a call handed it over: the id it went out under, the
    /// signed-in session and the Voice conversation it was made in. It only names the press in the owner's History
    /// (`VoiceHeldPress`) and is never Chat's id, never a target for Retry (`sessionID` is Chat's conversation) and
    /// never sent: an explicit Retry posts these words as a new Chat message.
    var voicePress: VoiceHeldPress?
    /// True once the server's own History says this exact Voice press was stored and never handed to the model, so the
    /// notice can say so. Unknown stays false; nothing here ever concludes that a press was or was not answered.
    var voiceNeverHandedToModel: Bool

    init(
        sessionID: String?,
        text: String,
        attachments: [PendingChatAttachment],
        uploadedAttachmentIDs: [String] = [],
        visualFrame: PendingVisualFrame?,
        draftRevision: UUID?,
        priorServerMessageIDs: Set<String>,
        failureMessage: String? = nil,
        press: ChatHeldPress? = nil,
        voicePress: VoiceHeldPress? = nil,
        voiceNeverHandedToModel: Bool = false
    ) {
        self.sessionID = sessionID
        self.text = text
        self.attachments = attachments
        self.uploadedAttachmentIDs = uploadedAttachmentIDs
        self.visualFrame = visualFrame
        self.draftRevision = draftRevision
        self.priorServerMessageIDs = priorServerMessageIDs
        self.failureMessage = failureMessage
        self.press = press
        self.voicePress = voicePress
        self.voiceNeverHandedToModel = voiceNeverHandedToModel
    }

    /// The same request with one more file, for a file picked for a kept request. A request with another file is a
    /// different message, so it is a new press; it still continues the same Home message or asks about the same email.
    func adding(_ attachment: PendingChatAttachment) -> PendingDispatchedSubmission {
        PendingDispatchedSubmission(
            sessionID: sessionID, text: text, attachments: attachments + [attachment],
            uploadedAttachmentIDs: uploadedAttachmentIDs, visualFrame: visualFrame,
            draftRevision: draftRevision, priorServerMessageIDs: priorServerMessageIDs,
            failureMessage: failureMessage,
            press: press?.renewed()
        )
    }
}

/// The search for Dan's conversation stopped with older History still unread, so none may be started.
private struct ConversationUnidentified: Error {}

typealias JarvisBackgroundTaskLease = ChatBackgroundTaskLease
typealias JarvisChatTurnRecoveryStore = ChatTurnRecoveryStore<PendingDispatchedSubmission>

extension ChatTurnRecoveryStore where PendingPayload == PendingDispatchedSubmission {
    /// Mail's Summarize, kept here rather than in Chat's single hand-off, so a second tap before Chat takes the first
    /// never replaces it. Each tap is a request of its own, with its email and a new press id, that Chat sends once it
    /// is free: never into a running reply, the composer or the shared draft. Nil for another account session.
    @discardableResult
    func askAboutMail(_ request: JarvisMailChatRequest, epoch: Int) -> UUID? {
        guard ChatSteeringContinuationPolicy.keptRequestIsSendable(text: request.words) else { return nil }
        return keepRequest(PendingDispatchedSubmission(
            sessionID: nil, text: request.words, attachments: [], visualFrame: nil, draftRevision: nil,
            priorServerMessageIDs: [],
            failureMessage: JarvisChatLocalization.string(.mailAskWaits, language: .en),
            press: .begin(mailSelection: request.selection)
        ), epoch: epoch, sendsWhenIdle: true)
    }
}

extension ChatBackgroundTaskLease {
    func install(_ identifier: UIBackgroundTaskIdentifier) {
        guard identifier != .invalid else { return }
        install { synchronous in
            Self.endOnMain(identifier, synchronous: synchronous)
        }
    }

    private static func endOnMain(_ identifier: UIBackgroundTaskIdentifier, synchronous: Bool) {
        if Thread.isMainThread {
            MainActor.assumeIsolated {
                UIApplication.shared.endBackgroundTask(identifier)
            }
        } else if synchronous {
            DispatchQueue.main.sync {
                MainActor.assumeIsolated {
                    UIApplication.shared.endBackgroundTask(identifier)
                }
            }
        } else {
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    UIApplication.shared.endBackgroundTask(identifier)
                }
            }
        }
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
        let draft = JarvisSharedChatDraft(client: client, editor: composerDraft)
        draft.onShow = { [weak self] text in self?.sharedDraftShowed(text) }
        return draft
    }()
    @Published var pendingAttachments: [PendingChatAttachment] = []
    /// The Home message the next question continues. Shown as a removable chip, and kept in the session's recovery
    /// store so a recreated Chat shows it beside the synced draft, armed Send included.
    @Published private(set) var homeFollowUp: ChatHomeFollowUp? {
        didSet {
            if oldValue != homeFollowUp { turnRecovery?.setHomeFollowUp(homeFollowUp, epoch: sessionEpoch) }
        }
    }
    @Published var isLoading = true
    @Published private(set) var isReadyForHandoff = false {
        didSet {
            if isReadyForHandoff {
                sendArmedHomeFollowUpIfIdle()
                sendWaitingRequestIfIdle()
            }
        }
    }
    @Published var isLoadingOlder = false
    @Published var isSending = false
    @Published private(set) var isAwaitingSharedSubmission = false
    @Published private(set) var canCancel = false
    private var optimisticMessageID: String?
    private let steeringQueue = ChatSteeringQueueCoordinator()
    private var thinkingPhrase = ""
    @Published var isCancelling = false
    @Published var resolvingConfirmationDecisions = [String: ConfirmationDecision]()
    @Published private(set) var answeringNotifications = Set<String>()
    /// Blocks whose data table is open. Held here, not in the block view, so it survives the list recycling the
    /// view when it scrolls away and the reply being replaced by its stored copy.
    @Published var expandedBlockDataIDs = Set<String>()
    @Published var dismissingActivityIDs = Set<String>()
    @Published var dismissingBackgroundTaskIDs = Set<String>()
    @Published var historyError: String?
    @Published var actionError: String?
    @Published private(set) var turnNotice: String?
    private var unconfirmedTurnID: String?
    /// True once a History page has been read, so having no conversation is known rather than unread. A waiting
    /// question never opens a second conversation because History could not be read.
    private(set) var hasReadHistory = false {
        didSet {
            if hasReadHistory && !oldValue {
                sendArmedHomeFollowUpIfIdle()
                sendWaitingRequestIfIdle()
            }
        }
    }
    /// The reply followed once more after its followed stream was lost, so a failing stream is never chased in a loop.
    private var refollowedTurn: ActiveChatTurn?
    @Published private(set) var replyFocusRequest: JarvisChatFocusRequest?
    @Published private(set) var prependAnchor: JarvisChatPrependAnchor?
    /// Retry keeps what was sent, including its attachments.
    @Published private(set) var failedTurn: FailedTurn?

    struct FailedTurn {
        let text: String
        let attachments: [PendingChatAttachment]
        let visualFrame: PendingVisualFrame?
        var restoredDraftRevision: UUID?
        /// Set only from the server's typed busy confirmation for this exact request (session, submission and the shared
        /// idempotency key) with the same conversation found answering. It is what lets an explicit Retry wait behind
        /// that reply. Without it, a bare 409 included, Retry stays with the owner and opens when the reply has ended.
        var busyRefusal: ChatSteeringContinuationPolicy.BusyRefusal?
        /// The press this request was posted as, so an explicit Retry of this same request sends the same id.
        var press: ChatHeldPress?
        /// The conversation this request was made for. An explicit Retry posts to it again even after the visible
        /// conversation moved on, so it never reaches a conversation the owner did not mean. Nil only before one
        /// existed, and then Retry uses the current one.
        var sessionID: String?
    }
    /// Requests set aside so no later send can overwrite, join or lose them: words handed over from Home or Search
    /// while a reply runs, and a failed request that only Retry held when a newer turn started. Oldest first, each its
    /// own message. The recovery store owns them, so they outlive this model when Chat is left and opened again; this is
    /// what the screen reads. Nothing sends them except an explicit Retry.
    @Published private(set) var keptRequests: [ChatKeptRequest<PendingDispatchedSubmission>] = []
    private var localKeptRequests = ChatKeptRequestList<PendingDispatchedSubmission>()
    /// The look at the Voice presses kept apart: one when a call's handoff is adopted, one when the owner taps Check. A new
    /// one replaces it; nothing starts it on a timer, and nothing it does ever sends.
    private var voicePressCheck: Task<Void, Never>?
    /// Names the latest look, so a replaced one cannot settle or clear the state of a newer one.
    private var voiceCheckGeneration = 0
    /// True while a look at a kept Voice press runs, so a second tap on Check does nothing extra.
    @Published private(set) var isCheckingKeptVoicePress = false
    /// The "check the conversation" notice the last call handed over, so a proven press can replace exactly that one.
    private var adoptedVoiceNotice: String?
    /// What the last hand-off from Home put in the composer, known by identity and never by its words.
    private var handoffClaim: ChatHandoffClaim?
    /// A held press that went back into the composer, known by the composer's input session and never by its words, so
    /// Send of exactly that text and those files keeps its id and any other text is a new press.
    private var composerPressClaim: ChatPressClaim?
    /// Where the file a Home plus choice is still waiting for goes. Nil for the owner's own plus menu, whose files
    /// always join the draft in front of them.
    private var plusChoice: ChatPlusChoice?
    /// What the picker that is open, or that just returned, was opened for.
    private var openPick: ChatPickTicket?
    /// A new frame of the screen being shared right now, or nil when nothing is shared. The screen sets it while a
    /// share is live. A request that carried a frame takes its frame from here when it starts again, never from storage.
    var liveFrame: (() -> PendingVisualFrame?)?
    @Published var statusLine: String?
    /// The reply as streamed so far. Readers always get all of it; the screen is told at most once per refresh
    /// interval, so a fast stream cannot keep the main thread busy laying Chat out again (#2858).
    var streamingText = "" {
        didSet { publishStreamingText() }
    }
    private static let streamingRefreshInterval = Duration.milliseconds(80)
    private var streamingRefresh: Task<Void, Never>?
    private var streamingRefreshedAt: ContinuousClock.Instant?

    private func publishStreamingText() {
        let now = ContinuousClock.now
        let due = streamingText.isEmpty
            || streamingRefreshedAt.map { $0.duration(to: now) >= Self.streamingRefreshInterval } ?? true
        if due {
            streamingRefresh?.cancel()
            streamingRefresh = nil
            streamingRefreshedAt = now
            objectWillChange.send()
        } else if streamingRefresh == nil {
            streamingRefresh = Task { [weak self] in
                try? await Task.sleep(for: Self.streamingRefreshInterval)
                guard !Task.isCancelled, let self else { return }
                self.streamingRefresh = nil
                self.streamingRefreshedAt = ContinuousClock.now
                self.objectWillChange.send()
            }
        }
    }
    @Published private(set) var acknowledgment: String?
    @Published private(set) var progressUpdates: [String] = []
    @Published private(set) var turnStartedAt: Date?
    @Published private(set) var isReconnecting = false
    @Published private var toolActivities: [ChatToolActivity] = []
    private var turnMessageIDs = Set<String>()
    private var toolStarts: [String: Date] = [:]
    private var toolEnds: [String: Date] = [:]

    private func liveStep(_ tool: ChatToolActivity) -> SynapseStep {
        SynapseStep(live: tool, started: toolStarts[tool.id], finished: toolEnds[tool.id])
    }

    private var placement = ChatToolPlacement(messages: [])

    var chatWork: SynapseTurn {
        if isSending { return SynapseTurn(steps: liveTools.map { liveStep($0) }, started: turnStartedAt) }
        // Observing a call elsewhere must never activate the local microphone, Stop or steering.
        return placement.spokenWork(sessionID: nil, events: toolActivities, starts: toolStarts, ends: toolEnds)
    }

    func voiceWork(sessionID: String?) -> SynapseTurn {
        guard let sessionID else { return SynapseTurn() }
        return placement.spokenWork(sessionID: sessionID, events: toolActivities, starts: toolStarts, ends: toolEnds)
    }

    func returnedFromCall() async {
        _ = await refreshHistory(.liveUpdate)
    }

    private var observedMemoryWriteIDs = Set<String>()
    /// Headlines of the Home messages this phone's questions were sent about, by message id.
    private var homeQuotes = [String: String]()

    var liveTools: [ChatToolActivity] { toolActivities.filter { $0.source == "chat" && turnMessageIDs.contains($0.messageId) } }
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
    private var sessionID: String? {
        didSet { if let sessionID { turnRecovery?.setChatSessionID(sessionID, epoch: sessionEpoch) } }
    }
    /// The conversation this screen stands in: a rebuilt screen whose History page held only Voice rows has none of
    /// its own, while the signed-in session still knows the one it used.
    private var standingSessionID: String? { sessionID ?? turnRecovery?.chatSessionID(epoch: sessionEpoch) }
    private var sessionLookup: Task<String, any Error>?
    private var activeMessageID: String? { lifecycle.activeMessageID }
    private var turnAcceptance: AsyncStream<String>.Continuation?
    private var acceptedTurnID: Task<String?, Never>?
    private var uploadedAttachmentIDs: [UUID: String] = [:]
    private var sentTurnAttachments: [ChatHistoryAttachment] = []
    private let photoLoader = JarvisChatPhotoLoader()
    private var locallyResolvedConfirmationIDs = Set<String>()
    private let turnRecovery: JarvisChatTurnRecoveryStore?
    private let sessionEpoch: Int
    /// The sign-in this conversation belongs to, so its reads never count under another. A fixture has none.
    let badgeAccount: String
    /// Home reads again when Chat is refused one of its messages.
    private let onHomeFollowUpRefused: @MainActor (JarvisHomeBriefingRef?) -> Void
    private let initialDraftRevision: UUID
    @Published private(set) var isSessionInvalidated = false
    private var recoveryObserverToken: ChatTurnRecoveryObserverToken?
    private var adoptedUndispatchedRetryID: UUID?
    private var lifecycle = ChatTurnObservationCoordinator()
    private let replyDetail = ChatReplyDetailRecovery()
    private var pendingDispatchedSubmission: PendingDispatchedSubmission?
    private var inFlightDispatchedSubmission: PendingDispatchedSubmission?
    private var inFlightUndispatchedSubmission: PendingDispatchedSubmission?
    private var activePreAckSubmissionID: UUID?
    private var sendTask: Task<Void, Never>?
    private var resumeTask: Task<Void, Never>?
    private var sendHandoffLease: JarvisBackgroundTaskLease?
    private var sendHandoffLeaseID: UUID?
    private var stopBackgroundLease: JarvisBackgroundTaskLease?
    private var stopBackgroundLeaseID: UUID?
    private var didLoad = false
    /// The warm-up's History read, reused by the first open so it is not read twice.
    private var preparedHistory: (task: Task<ChatHistoryPage, any Error>, started: ContinuousClock.Instant)?
    private static let preparedHistoryLifetime = Duration.seconds(60)
    private var needsPostLoadResumeRecovery = false
    private var fixtureTurnUsed = false
    private var activityRefreshID = UUID()
    private var initialActivityRead: Task<Void, Never>?
    let fixtureMode: Bool
    let startupError: String?
    /// The session's Calendar and Mail write receipts.
    var receipts: JarvisWriteReceipts?

    private static let preDispatchCancellationMessage =
        "Message was not sent before Jarvis went to the background. Send again when ready."

    var hasLoaded: Bool { didLoad }
    var isObservationSuspended: Bool { lifecycle.isObservationSuspended }
    var hasValidSession: Bool { isSessionValid }

    private var isSessionValid: Bool {
        !isSessionInvalidated && (turnRecovery?.isCurrent(epoch: sessionEpoch) ?? true)
    }

    func prepareForActiveLoad() {
        guard isSessionValid else { return }
        lifecycle.resumeObservation()
    }

    func clearInitialReplyTarget() {
        replyTarget = nil
    }

    /// The alert Chat was opened for, before the first load. A kept conversation may have been made earlier.
    func setInitialReplyTarget(_ target: JarvisReplyNotificationTarget?) {
        guard !didLoad else { return }
        replyTarget = target
    }

    /// Reads the latest History page before Chat is opened, so it opens on the conversation. Only this one read: nothing
    /// is marked, reattached, sent or downloaded, and the first open still runs its full load.
    func prepareForDisplay() async {
        guard !fixtureMode, isSessionValid, !didLoad, preparedHistory == nil, messages.isEmpty, let client else { return }
        let task = Task { try await client.history() }
        preparedHistory = (task, .now)
        guard let page = try? await task.value else {
            if preparedHistory?.task == task { preparedHistory = nil }
            return
        }
        // A load that began meanwhile owns the transcript and takes this read itself.
        guard isSessionValid, !didLoad, messages.isEmpty else { return }
        apply(page, replacing: true)
        historyPaging.replaceHistory(nextCursor: page.nextCursor, pageIDs: page.messages.map(\.id))
        isLoading = false
    }

    /// An alert may name something newer than the warm-up read, so its open reads History again.
    func discardPreparedHistory() {
        preparedHistory = nil
    }

    private func recentPreparedHistory() async -> ChatHistoryPage? {
        guard let prepared = preparedHistory,
              prepared.started.duration(to: .now) < Self.preparedHistoryLifetime else { return nil }
        return try? await prepared.task.value
    }

    private func chatCopy(_ key: JarvisChatLocalizationKey) -> String {
        JarvisChatLocalization.string(key, language: appLanguage)
    }

    private var appLanguage: JarvisAppLanguage { .en }

    init(
        client: JarvisClient?,
        fixtureMode: Bool = false,
        startupError: String? = nil,
        replyTarget: JarvisReplyNotificationTarget? = nil,
        turnRecovery: JarvisChatTurnRecoveryStore? = nil,
        sessionEpoch: Int = 0,
        onHomeFollowUpRefused: @escaping @MainActor (JarvisHomeBriefingRef?) -> Void = { _ in }
    ) {
        self.onHomeFollowUpRefused = onHomeFollowUpRefused
        self.client = client.map { JarvisChatClient(client: $0, supportsMessageDrafts: true) }
        nowClient = client.map { JarvisNowFeedClient(client: $0) }
        updatesClient = client.map { JarvisWorkspaceClient(client: $0) }
        factoryClient = client.map { JarvisFactoryClient(client: $0) }
        watchClient = client.map { VisionWatchClient(client: $0) }
        if let client { JarvisFactoryLiveActivityController.configure(client: client) }
        self.fixtureMode = fixtureMode
        self.startupError = startupError
        self.replyTarget = replyTarget
        self.turnRecovery = turnRecovery
        self.sessionEpoch = sessionEpoch
        badgeAccount = fixtureMode ? "" : JarvisOpeningEvidence.account
        initialDraftRevision = composerDraft.value.revision
        // Scope shared recovery synchronously to this epoch before adopting anything, even if ContentView's
        // async `.task(id: sessionEpoch)` has not executed yet.
        turnRecovery?.activate(epoch: sessionEpoch)
        recoveryObserverToken = turnRecovery?.observeStateChanges { [weak self] in
            self?.handleTurnRecoveryStateChange()
        }
        // Before adopting a kept request, so restored words never pick up a message chosen for something else.
        homeFollowUp = turnRecovery?.homeFollowUp(epoch: sessionEpoch)
        adoptSharedTurnRecovery()
        syncSharedSubmissionState()
        refreshKeptRequests()
        if fixtureMode && JarvisChatPhotoFixture.isEnabled {
            pendingAttachments = JarvisChatPhotoFixture.pending
            composerDraft.value.replace(with: "Synthetic photo draft")
        }
    }

    private var hasActiveSharedPreAckSubmission: Bool {
        isAwaitingSharedSubmission || (turnRecovery?.hasActivePreAckSubmission(epoch: sessionEpoch) ?? false)
    }

    private var hasPendingDispatchedSubmission: Bool {
        lifecycle.pendingSubmissionRecovery ||
            pendingDispatchedSubmission != nil ||
            (turnRecovery?.hasPendingSubmissionRecovery(epoch: sessionEpoch) ?? false)
    }

    /// While this model shows the running reply, Send adds to it, also before the server has accepted the request. A
    /// recreated model that is only waiting for that acceptance still sends nothing.
    var canSend: Bool {
        isSessionValid && composerDraft.hasMessage && !fixtureTurnUnavailable
            && (!hasActiveSharedPreAckSubmission || isSending)
    }

    var fixtureTurnUnavailable: Bool { fixtureMode && !JarvisChatFeedbackFixtureTransport.isEnabled && fixtureTurnUsed }
    var hasOlderMessages: Bool { historyPaging.nextCursor != nil }

    var backgroundPresentation: BackgroundTaskPresentation {
        BackgroundTaskPresentation(tasks: backgroundTasks)
    }

    var needsYouCount: Int {
        JarvisNowBar.needsYouCount(feed: nowFeed, tasks: backgroundPresentation)
    }

    /// Nil while nothing needs Dan and Activity is readable, so Chat draws no Now bar.
    var nowTitle: String? {
        JarvisNowBar.title(needsYou: needsYouCount, isUnavailable: activityError != nil)
    }

    @discardableResult
    func loadPrimaryOutcome(
        startsActivityStream: Bool = false,
        onReplyTargetApplied: (@MainActor () -> Void)? = nil
    ) async -> ChatWarmOpenOutcome {
        guard isSessionValid, !didLoad else { return .supersededOrInvalidated }
        didLoad = true
        guard let client else {
            historyError = startupError ?? "Chat is unavailable."
            isLoading = false
            if isSessionValid
                && !Task.isCancelled
                && !lifecycle.isObservationSuspended
                && !hasActiveSharedPreAckSubmission
                && !needsPostLoadResumeRecovery {
                isReadyForHandoff = true
            }
            return .unavailableOrFailed
        }

        let generation = beginHistoryLoad()
        isLoading = messages.isEmpty
        var completedHistoryLoad = false
        var recoverySettled = false
        var primaryLoadFailed = false
        let initialReplyTarget = replyTarget
        defer {
            let cleanup = historyCoordinator.finishPrimaryLoad(
                generation,
                completed: completedHistoryLoad,
                isObservationSuspended: lifecycle.isObservationSuspended,
                hasActiveSharedPreAckSubmission: hasActiveSharedPreAckSubmission,
                isSessionValid: isSessionValid,
                recoverySettled: recoverySettled,
                taskCancelled: Task.isCancelled,
                needsPostLoadResumeRecovery: needsPostLoadResumeRecovery
            )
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
            switch await loadReplyTarget(target, generation: generation) {
            case .finished:
                completedHistoryLoad = true
                onReplyTargetApplied?()
            case .unavailableOrFailed:
                completedHistoryLoad = true
                primaryLoadFailed = true
            case .interrupted:
                return .interrupted
            case .supersededOrInvalidated:
                return .supersededOrInvalidated
            }
        } else {
            do {
                let prepared = await recentPreparedHistory()
                let page: ChatHistoryPage
                if let prepared { page = prepared } else { page = try await client.history() }
                guard isSessionValid, historyCoordinator.isCurrentGeneration(generation) else {
                    return .supersededOrInvalidated
                }
                guard !Task.isCancelled, !lifecycle.isObservationSuspended else { return .interrupted }
                preparedHistory = nil
                apply(page, replacing: true)
                historyPaging.replaceHistory(nextCursor: page.nextCursor, pageIDs: page.messages.map(\.id))
                historyError = nil
                completedHistoryLoad = true
            } catch {
                guard isSessionValid, historyCoordinator.isCurrentGeneration(generation) else {
                    return .supersededOrInvalidated
                }
                guard !Task.isCancelled, !(error is CancellationError) else { return .interrupted }
                historyError = message(for: error)
                completedHistoryLoad = true
                primaryLoadFailed = true
            }
        }
        guard completedHistoryLoad, isSessionValid, historyCoordinator.isCurrentGeneration(generation) else {
            return interruptedOrSupersededOutcome(for: generation)
        }
        endPrimaryHistoryLoad(generation)
        isLoading = false
        guard historyCoordinator.canContinuePrimaryLoad(
            generation,
            taskCancelled: Task.isCancelled,
            isObservationSuspended: lifecycle.isObservationSuspended,
            isSessionValid: isSessionValid
        ) else {
            let outcome = interruptedOrSupersededOutcome(for: generation)
            if outcome == .interrupted {
                needsPostLoadResumeRecovery = true
            }
            return outcome
        }
        await waitForSharedPreAckHandoffIfNeeded()
        guard historyCoordinator.canContinuePrimaryLoad(
            generation,
            taskCancelled: Task.isCancelled,
            isObservationSuspended: lifecycle.isObservationSuspended,
            isSessionValid: isSessionValid
        ) else {
            let outcome = interruptedOrSupersededOutcome(for: generation)
            if outcome == .interrupted {
                needsPostLoadResumeRecovery = true
            }
            return outcome
        }
        adoptSharedTurnRecovery()
        syncSharedSubmissionState()
        if hasPendingDispatchedSubmission {
            await resolvePendingDispatchedSubmissionIfNeeded()
        } else {
            _ = await reattachActiveTurnIfNeeded()
        }
        guard historyCoordinator.canContinuePrimaryLoad(
            generation,
            taskCancelled: Task.isCancelled,
            isObservationSuspended: lifecycle.isObservationSuspended,
            isSessionValid: isSessionValid
        ) else {
            let outcome = interruptedOrSupersededOutcome(for: generation)
            if outcome == .interrupted {
                needsPostLoadResumeRecovery = true
            }
            return outcome
        }
        if !hasActiveSharedPreAckSubmission {
            recoverySettled = true
            isReadyForHandoff = true
        } else {
            needsPostLoadResumeRecovery = true
        }
        if startsActivityStream { await refreshOnActivityConnection() }
        else { await refreshActivity() }
        guard isSessionValid, historyCoordinator.isCurrentGeneration(generation) else {
            return .supersededOrInvalidated
        }
        guard !Task.isCancelled, !lifecycle.isObservationSuspended else {
            needsPostLoadResumeRecovery = true
            return .interrupted
        }
        if recoverySettled && !hasActiveSharedPreAckSubmission {
            needsPostLoadResumeRecovery = false
        }
        return primaryLoadFailed ? .unavailableOrFailed : .completed
    }

    private static var piWarmThrottle = PiWarmThrottle()

    /// Primes the PI conversation at most once per throttle interval per app run.
    /// Fire and forget: a failure stays silent here and the next PI send reports the honest error.
    func warmPiIfNeeded() {
        guard !fixtureMode, isSessionValid, let client, Self.piWarmThrottle.shouldWarm() else { return }
        Task { _ = try? await client.piWarm() }
    }

    func retryHistory(onReplyTargetApplied: (@MainActor () -> Void)? = nil) async {
        guard isSessionValid, let client else { return }
        let generation = beginHistoryLoad()
        let previousError = historyError
        isLoading = true
        historyError = nil
        defer {
            endPrimaryHistoryLoad(generation)
            if historyCoordinator.isCurrentGeneration(generation) { isLoading = false }
        }
        if let target = retryReplyTarget {
            switch await loadReplyTarget(target, generation: generation) {
            case .finished:
                onReplyTargetApplied?()
            case .unavailableOrFailed:
                // `loadReplyTarget` already updated `historyError`, `actionError`, and `retryReplyTarget`.
                break
            case .interrupted:
                if isSessionValid,
                   historyCoordinator.isCurrentGeneration(generation),
                   historyError == nil {
                    historyError = previousError
                }
            case .supersededOrInvalidated:
                break
            }
            return
        }
        do {
            let page = try await client.history()
            guard !Task.isCancelled, isSessionValid, historyCoordinator.isCurrentGeneration(generation) else { return }
            apply(page, replacing: true)
            historyPaging.replaceHistory(nextCursor: page.nextCursor, pageIDs: page.messages.map(\.id))
        } catch {
            guard !Task.isCancelled, isSessionValid, historyCoordinator.isCurrentGeneration(generation) else { return }
            historyError = message(for: error)
        }
    }

    func loadOlder() async {
        guard isSessionValid,
              let client,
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
            guard !Task.isCancelled, isSessionValid, historyCoordinator.canApplyOlderLoad(token) else { return }
            apply(page, replacing: false, older: true)
            historyPaging.appendOlderPage(nextCursor: page.nextCursor)
            if let anchorID, messages.first?.id != anchorID {
                prependAnchorRevision += 1
                prependAnchor = JarvisChatPrependAnchor(revision: prependAnchorRevision, messageID: anchorID)
            }
        } catch {
            guard !Task.isCancelled, isSessionValid, historyCoordinator.canApplyOlderLoad(token) else { return }
            actionError = message(for: error)
        }
    }

    private enum ReplyTargetLoadStatus {
        case finished
        case unavailableOrFailed
        case interrupted
        case supersededOrInvalidated
    }

    private func interruptedOrSupersededOutcome(for generation: Int) -> ChatWarmOpenOutcome {
        guard isSessionValid, historyCoordinator.isCurrentGeneration(generation) else {
            return .supersededOrInvalidated
        }
        return .interrupted
    }

    @discardableResult
    func openReplyTarget(_ target: JarvisReplyNotificationTarget) async -> ChatWarmOpenOutcome {
        guard isSessionValid else { return .supersededOrInvalidated }
        let generation = beginHistoryLoad()
        replyTarget = nil
        didLoad = true
        isLoading = messages.isEmpty
        var completedAttempt = false
        var recoverySettled = false
        defer {
            let cleanup = historyCoordinator.finishPrimaryLoad(
                generation,
                completed: completedAttempt,
                isObservationSuspended: lifecycle.isObservationSuspended,
                hasActiveSharedPreAckSubmission: hasActiveSharedPreAckSubmission,
                isSessionValid: isSessionValid,
                recoverySettled: recoverySettled,
                taskCancelled: Task.isCancelled,
                needsPostLoadResumeRecovery: needsPostLoadResumeRecovery
            )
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
        switch await loadReplyTarget(target, generation: generation) {
        case .finished:
            completedAttempt = true
        case .unavailableOrFailed:
            completedAttempt = true
            if !isReadyForHandoff {
                needsPostLoadResumeRecovery = true
            }
            return .unavailableOrFailed
        case .interrupted:
            return .interrupted
        case .supersededOrInvalidated:
            return .supersededOrInvalidated
        }
        guard isSessionValid, historyCoordinator.isCurrentGeneration(generation) else {
            return .supersededOrInvalidated
        }
        endPrimaryHistoryLoad(generation)
        isLoading = false
        guard historyCoordinator.canContinuePrimaryLoad(
            generation,
            taskCancelled: Task.isCancelled,
            isObservationSuspended: lifecycle.isObservationSuspended,
            isSessionValid: isSessionValid
        ) else {
            let outcome = interruptedOrSupersededOutcome(for: generation)
            if outcome == .interrupted {
                needsPostLoadResumeRecovery = true
            }
            return outcome
        }
        await waitForSharedPreAckHandoffIfNeeded()
        guard historyCoordinator.canContinuePrimaryLoad(
            generation,
            taskCancelled: Task.isCancelled,
            isObservationSuspended: lifecycle.isObservationSuspended,
            isSessionValid: isSessionValid
        ) else {
            let outcome = interruptedOrSupersededOutcome(for: generation)
            if outcome == .interrupted {
                needsPostLoadResumeRecovery = true
            }
            return outcome
        }
        adoptSharedTurnRecovery()
        syncSharedSubmissionState()
        if hasPendingDispatchedSubmission {
            await resolvePendingDispatchedSubmissionIfNeeded()
        } else {
            _ = await reattachActiveTurnIfNeeded()
        }
        guard historyCoordinator.canContinuePrimaryLoad(
            generation,
            taskCancelled: Task.isCancelled,
            isObservationSuspended: lifecycle.isObservationSuspended,
            isSessionValid: isSessionValid
        ) else {
            let outcome = interruptedOrSupersededOutcome(for: generation)
            if outcome == .interrupted {
                needsPostLoadResumeRecovery = true
            }
            return outcome
        }
        if !hasActiveSharedPreAckSubmission {
            recoverySettled = true
            isReadyForHandoff = true
        } else {
            needsPostLoadResumeRecovery = true
        }
        await refreshActivity()
        guard isSessionValid, historyCoordinator.isCurrentGeneration(generation) else {
            return .supersededOrInvalidated
        }
        guard !Task.isCancelled, !lifecycle.isObservationSuspended else {
            needsPostLoadResumeRecovery = true
            return .interrupted
        }
        if recoverySettled && !hasActiveSharedPreAckSubmission {
            needsPostLoadResumeRecovery = false
        }
        return .completed
    }

    @discardableResult
    func openProactiveContext() async -> ChatWarmOpenOutcome {
        guard isSessionValid else { return .supersededOrInvalidated }
        replyTarget = nil
        retryReplyTarget = nil
        replyFocusRequest = nil
        if !didLoad {
            return await loadPrimaryOutcome()
        }
        let generation = beginHistoryLoad()
        isLoading = messages.isEmpty
        if messages.isEmpty { historyError = nil }
        var completedRefresh = false
        var recoverySettled = false
        defer {
            let cleanup = historyCoordinator.finishPrimaryLoad(
                generation,
                completed: completedRefresh,
                isObservationSuspended: lifecycle.isObservationSuspended,
                hasActiveSharedPreAckSubmission: hasActiveSharedPreAckSubmission,
                isSessionValid: isSessionValid,
                recoverySettled: recoverySettled,
                taskCancelled: Task.isCancelled,
                needsPostLoadResumeRecovery: needsPostLoadResumeRecovery
            )
            if cleanup.clearLoading { isLoading = false }
            if cleanup.markReadyForHandoff { isReadyForHandoff = true }
            if cleanup.allowInitialLoadRetry, !isReadyForHandoff {
                didLoad = false
            }
        }
        let page = await refreshHistory(.normal, supersedingGeneration: generation)
        guard isSessionValid, historyCoordinator.isCurrentGeneration(generation) else {
            return .supersededOrInvalidated
        }
        guard !Task.isCancelled, !lifecycle.isObservationSuspended else {
            return .interrupted
        }
        guard page != nil else {
            completedRefresh = true
            if !isReadyForHandoff {
                needsPostLoadResumeRecovery = true
            }
            return .unavailableOrFailed
        }
        completedRefresh = true
        endPrimaryHistoryLoad(generation)
        isLoading = false
        guard historyCoordinator.canContinuePrimaryLoad(
            generation,
            taskCancelled: Task.isCancelled,
            isObservationSuspended: lifecycle.isObservationSuspended,
            isSessionValid: isSessionValid
        ) else {
            let outcome = interruptedOrSupersededOutcome(for: generation)
            if outcome == .interrupted {
                needsPostLoadResumeRecovery = true
            }
            return outcome
        }
        await waitForSharedPreAckHandoffIfNeeded()
        guard historyCoordinator.canContinuePrimaryLoad(
            generation,
            taskCancelled: Task.isCancelled,
            isObservationSuspended: lifecycle.isObservationSuspended,
            isSessionValid: isSessionValid
        ) else {
            let outcome = interruptedOrSupersededOutcome(for: generation)
            if outcome == .interrupted {
                needsPostLoadResumeRecovery = true
            }
            return outcome
        }
        adoptSharedTurnRecovery()
        syncSharedSubmissionState()
        if hasPendingDispatchedSubmission {
            await resolvePendingDispatchedSubmissionIfNeeded()
        } else {
            _ = await reattachActiveTurnIfNeeded()
        }
        guard historyCoordinator.canContinuePrimaryLoad(
            generation,
            taskCancelled: Task.isCancelled,
            isObservationSuspended: lifecycle.isObservationSuspended,
            isSessionValid: isSessionValid
        ) else {
            let outcome = interruptedOrSupersededOutcome(for: generation)
            if outcome == .interrupted {
                needsPostLoadResumeRecovery = true
            }
            return outcome
        }
        if !hasActiveSharedPreAckSubmission {
            recoverySettled = true
            isReadyForHandoff = true
        } else {
            needsPostLoadResumeRecovery = true
        }
        await refreshActivity()
        guard isSessionValid, historyCoordinator.isCurrentGeneration(generation) else {
            return .supersededOrInvalidated
        }
        guard !Task.isCancelled, !lifecycle.isObservationSuspended else {
            needsPostLoadResumeRecovery = true
            return .interrupted
        }
        if recoverySettled && !hasActiveSharedPreAckSubmission {
            needsPostLoadResumeRecovery = false
        }
        return .completed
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

    private func loadReplyTarget(_ target: JarvisReplyNotificationTarget, generation: Int) async -> ReplyTargetLoadStatus {
        guard isSessionValid, historyCoordinator.isCurrentGeneration(generation) else {
            return .supersededOrInvalidated
        }
        guard let client else {
            if messages.isEmpty {
                retryReplyTarget = target
                historyError = startupError ?? "Chat is unavailable."
            }
            actionError = "Chat is open, but Jarvis could not load this exact reply."
            return .unavailableOrFailed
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
                    guard !Task.isCancelled,
                          self.isSessionValid,
                          !self.lifecycle.isObservationSuspended,
                          self.historyCoordinator.isCurrentGeneration(generation) else {
                        throw CancellationError()
                    }
                    // Always query the unified multi-session timeline so tapping a reply or proactive push never
                    // isolates Chat to one session or loses Load earlier messages.
                    return try await client.history(limit: limit, before: before)
                },
                applyPage: { page, replacing, older, updatedPaging in
                    guard !Task.isCancelled,
                          self.isSessionValid,
                          !self.lifecycle.isObservationSuspended,
                          self.historyCoordinator.isCurrentGeneration(generation) else { return false }
                    self.apply(page, replacing: replacing, older: older)
                    self.historyPaging = updatedPaging
                    return true
                }
            )
            guard isSessionValid, historyCoordinator.isCurrentGeneration(generation) else {
                return .supersededOrInvalidated
            }
            guard !Task.isCancelled, !lifecycle.isObservationSuspended else { return .interrupted }
            switch resolution {
            case .found:
                retryReplyTarget = nil
                replyFocusRevision += 1
                replyFocusRequest = JarvisChatFocusRequest(revision: replyFocusRevision, messageID: target.messageID)
                historyError = nil
                actionError = nil
                return .finished
            case .missing:
                retryReplyTarget = nil
                replyFocusRequest = nil
                actionError = "Chat is open, but the exact reply is no longer available in this conversation."
                return .finished
            case .superseded:
                return interruptedOrSupersededOutcome(for: generation) == .interrupted
                    ? .interrupted
                    : .supersededOrInvalidated
            }
        } catch {
            guard isSessionValid, historyCoordinator.isCurrentGeneration(generation) else {
                return .supersededOrInvalidated
            }
            guard !Task.isCancelled, !(error is CancellationError) else {
                return .interrupted
            }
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
            return .unavailableOrFailed
        }
    }

    /// Adds a picked or captured file. It joins the draft in front of the owner, as it always did, unless a Home plus
    /// choice is waiting for it and the composer is no longer exactly as that choice left it: then it is kept as a
    /// request of its own, decided here when the file arrives and never at the moment the picker opened, so a draft
    /// edited while a picker was open is never given a file it was not meant to have. The `ticket` says what the picker
    /// was opened for: a file that arrives after that choice was replaced is kept as a request of its own, and one that
    /// arrives after the sign-in ended is not attached anywhere and says so, and one that arrives after the conversation
    /// changed is kept as a request of its own with the conversation it was picked for, never attached to the new one,
    /// so a slow picker never loses a file in silence or hands it to another choice, conversation or account.
    func addAttachment(name: String, contentType: String, data: Data, ticket: ChatPickTicket? = nil) {
        let attachment = PendingChatAttachment(name: name, contentType: contentType, data: data)
        let placement = ChatPickPolicy.placement(
            ticket: ticket, currentChoice: plusChoice?.handoffID, currentSessionID: sessionID, isSessionValid: isSessionValid
        )
        switch placement {
        case .asOpened:
            break
        case .keepOnItsOwn:
            if keepFileOnItsOwn(attachment), let key = placement.copyKey { turnNotice = chatCopy(key) }
            return
        case .keepApartFromConversation(let openedIn):
            if keepFileOnItsOwn(attachment, openedIn: openedIn), let key = placement.copyKey { turnNotice = chatCopy(key) }
            return
        case .refuse:
            if let key = placement.copyKey { actionError = chatCopy(key) }
            return
        }
        if attachmentDestination == .apart {
            addAttachmentApart(attachment)
            return
        }
        if let refusal = attachmentRefusal(attachment, alreadyThere: pendingAttachments.count) {
            actionError = refusal
            return
        }
        pendingAttachments.append(attachment)
        plusChoice?.didJoinComposer(composer: composerDraft.value, attachmentIDs: pendingAttachments.map(\.id))
        actionError = nil
    }

    /// What a picker is opened for, taken the moment it opens (the screen presents the picker right after). The result
    /// reads it first thing when it arrives, so a later picker or choice never changes what an earlier one was for.
    func beginPick() {
        openPick = ChatPickTicket(handoffID: plusChoice?.handoffID, sessionID: sessionID)
    }

    var pickedTicket: ChatPickTicket? { openPick }

    /// A file that nothing else holds, kept as a request of its own with a preview of its own. It joins no draft and no
    /// choice, and nothing is sent. False when it was refused, with the reason shown.
    @discardableResult
    private func keepFileOnItsOwn(_ attachment: PendingChatAttachment, openedIn: String? = nil) -> Bool {
        if let refusal = attachmentRefusal(attachment, alreadyThere: 0) {
            actionError = refusal
            return false
        }
        guard keepRequest(PendingDispatchedSubmission(
            sessionID: openedIn ?? sessionID, text: "", attachments: [attachment], visualFrame: nil,
            draftRevision: nil, priorServerMessageIDs: []
        )) != nil else {
            actionError = chatCopy(.pickSignedOut)
            return false
        }
        actionError = nil
        return true
    }

    private func attachmentRefusal(_ attachment: PendingChatAttachment, alreadyThere: Int) -> String? {
        guard alreadyThere < ChatAttachmentLimits.maximumCount else { return chatCopy(.errTooMany) }
        guard !attachment.data.isEmpty, attachment.data.count <= ChatAttachmentLimits.maximumFileBytes else {
            return "Each attachment must be 20 MB or smaller."
        }
        if attachment.contentType.hasPrefix("image/"), attachment.data.count > ChatAttachmentLimits.maximumImageBytes {
            return "Images must be 10 MB or smaller."
        }
        return nil
    }

    private var attachmentDestination: ChatPlusChoice.Destination {
        plusChoice?.destination(composer: composerDraft.value, attachmentIDs: pendingAttachments.map(\.id)) ?? .composer
    }

    private var currentKeptRequests: [ChatKeptRequest<PendingDispatchedSubmission>] {
        turnRecovery?.keptRequests(epoch: sessionEpoch) ?? localKeptRequests.requests
    }

    /// The files a pick would be added next to: the composer's own, or the request kept apart for a Home plus choice.
    private var filesBesideNextPick: Int {
        switch attachmentDestination {
        case .composer:
            return pendingAttachments.count
        case .apart:
            guard let id = plusChoice?.apartRequestID else { return 0 }
            return currentKeptRequests.first { $0.id == id }?.payload.attachments.count ?? 0
        }
    }

    /// How many more files the next pick may add, with the same limit as ever, counted where the files will go.
    var attachmentCapacity: Int {
        max(0, ChatAttachmentLimits.maximumCount - filesBesideNextPick)
    }

    /// The number the next picked photo is named with.
    var nextAttachmentNumber: Int { filesBesideNextPick + 1 }

    /// A file for a Home plus choice that the composer cannot take. It joins the request kept for that choice, so the
    /// words and the files picked for them stay one message, or becomes a request of its own once that one is gone.
    /// Nothing is sent and the draft is not touched.
    private func addAttachmentApart(_ attachment: PendingChatAttachment) {
        guard var choice = plusChoice else {
            keepFileOnItsOwn(attachment)
            return
        }
        let live = choice.apartRequestID.flatMap { id in currentKeptRequests.first { $0.id == id } }
        if let refusal = attachmentRefusal(attachment, alreadyThere: live?.payload.attachments.count ?? 0) {
            actionError = refusal
            return
        }
        if let live, updateKeptRequest(id: live.id, { $0 = $0.adding(attachment) }) {
            actionError = nil
            return
        }
        guard let id = keepRequest(PendingDispatchedSubmission(
            sessionID: sessionID, text: "", attachments: [attachment], visualFrame: nil,
            draftRevision: nil, priorServerMessageIDs: []
        )) else {
            actionError = chatCopy(.pickSignedOut)
            return
        }
        choice.didKeepApart(requestID: id)
        plusChoice = choice
        actionError = nil
    }

    /// The owner opened the plus menu themselves, which has no choice waiting: its files join the draft in front of them.
    func endPlusChoice() {
        plusChoice = nil
    }

    /// A meal photo from Health or Home Scan. It joins the composer, as an unsent preview, only when the composer is
    /// free (no words and no files). Beside any other draft it is kept as a request of its own with a preview of its
    /// own, so it is never attached to an unrelated message. Nothing is sent either way. True when the composer took it.
    @discardableResult
    func placeMealPhoto(_ data: Data) -> Bool {
        plusChoice = nil
        let photo = PendingChatAttachment(name: "Meal.jpg", contentType: "image/jpeg", data: data)
        if ChatSteeringContinuationPolicy.composerIsFree(
            composerText: composerDraft.value.text, hasPendingAttachments: !pendingAttachments.isEmpty
        ) {
            let before = pendingAttachments.count
            holdBackHomeFollowUp()
            addAttachment(name: photo.name, contentType: photo.contentType, data: data)
            return pendingAttachments.count > before
        }
        guard isSessionValid else {
            actionError = chatCopy(.pickSignedOut)
            return false
        }
        keepFileOnItsOwn(photo)
        return false
    }

    func removeAttachment(_ attachment: PendingChatAttachment) {
        pendingAttachments.removeAll { $0.id == attachment.id }
        uploadedAttachmentIDs[attachment.id] = nil
    }

    /// Continue in Chat from a Home message: nothing is sent now. Words typed on Home wait in the composer, or beside an
    /// unsent draft as a request of their own that continues the same message. A draft already there is not about it, so
    /// the message waits for the next question unless Dan adds it to that draft. A saved draft that comes back later
    /// makes it wait the same way.
    func continueHomeMessage(_ followUp: ChatHomeFollowUp, words: String, handoffID: UUID) {
        if words.isEmpty, chooseAgainForRetry(followUp) { return }
        let composerFree = ChatSteeringContinuationPolicy.composerIsFree(
            composerText: composerDraft.value.text, hasPendingAttachments: !pendingAttachments.isEmpty
        )
        if case .keepApart = placeHandoff(words, handoffID: handoffID, sendsAtOnce: false, choiceUsesComposer: false) {
            keepHandoffRequest(words, visualFrame: nil, voicePress: nil, press: .begin(homeFollowUp: followUp.chosen))
            return
        }
        if homeFollowUp?.refusal != nil {
            composerPressClaim = nil
            actionError = nil
        }
        homeFollowUp = .selecting(
            followUp, over: homeFollowUp, composerIsFree: composerFree, words: composerDraft.value.text
        )
    }

    /// Choosing a refused card again on Home answers the refusal of the question Retry holds for it.
    private func chooseAgainForRetry(_ followUp: ChatHomeFollowUp) -> Bool {
        if failedTurn != nil {
            guard !composerCarriesRefusedRequest, let press = failedTurn?.press?.choosingAgain(followUp) else {
                return false
            }
            failedTurn?.press = press
            turnRecovery?.clearUndispatchedRetry(epoch: sessionEpoch)
        } else {
            guard let kept = keptRequests.first, let press = kept.payload.press?.choosingAgain(followUp) else {
                return false
            }
            updateKeptRequest(id: kept.id) {
                $0.press = press
                $0.failureMessage = nil
            }
        }
        turnNotice = nil
        actionError = chatCopy(.homeFollowUpChosenAgain)
        return true
    }

    /// Add to message, or the composer emptied: the waiting Home message joins what comes next.
    func attachHomeFollowUp() {
        guard var followUp = homeFollowUp, followUp.awaitsDraft else { return }
        followUp.awaitsDraft = false
        followUp.words = composerDraft.value.text
        homeFollowUp = followUp
    }

    /// Words from elsewhere took the composer: they are not about the chosen message, which waits for the next one.
    private func holdBackHomeFollowUp() {
        if homeFollowUp?.awaitsDraft == false { homeFollowUp?.awaitsDraft = true }
    }

    /// A saved or synced draft put words the message was not chosen with into the composer.
    private func sharedDraftShowed(_ text: String) {
        if !text.isEmpty, text != homeFollowUp?.words { holdBackHomeFollowUp() }
        sendArmedHomeFollowUpIfIdle()
    }

    /// Leaving Chat: the message keeps the words it goes with, and an armed question he has not changed since pressing
    /// Send may come back with the saved draft. A Send armed with attached files is cancelled, so it never goes while
    /// Chat is away.
    func leaveHomeQuestion() {
        guard var followUp = homeFollowUp, !followUp.awaitsDraft else { return }
        followUp.words = composerDraft.value.text
        if var armed = followUp.armed {
            let step = followUp.armedStep(
                composer: composerDraft.value, attachmentIDs: pendingAttachments.map(\.id), sessionID: sessionID
            )
            armed.leftChat = true
            followUp.armed = step == .disarm || !armed.attachmentIDs.isEmpty ? nil : armed
        }
        homeFollowUp = followUp
    }

    func composerEmptinessChanged() {
        if composerDraft.value.text.isEmpty, pendingAttachments.isEmpty { attachHomeFollowUp() }
        sendArmedHomeFollowUpIfIdle()
    }

    /// The chip's remove button: the next Send goes without the Home message, also for a restored draft.
    func removeHomeFollowUp() {
        guard let removed = homeFollowUp else { return }
        homeFollowUp = nil
        if composerPressClaim?.press.homeFollowUp?.ref == removed.ref { composerPressClaim = nil }
        if removed.refusal != nil { actionError = nil }
        if failedTurn?.press?.homeFollowUp?.ref == removed.ref, composerCarriesRefusedRequest {
            failedTurn = nil
            actionError = nil
            turnRecovery?.clearUndispatchedRetry(epoch: sessionEpoch)
        }
    }

    /// The Home message of the question Retry holds, when the composer does not already show it.
    var retryHomeFollowUp: ChatHomeFollowUp? {
        guard isSessionValid, let candidate = retryCandidate else { return nil }
        if failedTurn != nil, composerCarriesRefusedRequest { return nil }
        return candidate.press?.homeFollowUp
    }

    /// Dan's removal of the Home message from the question Retry holds: it then goes on its own.
    func removeRetryHomeFollowUp() {
        if failedTurn != nil {
            failedTurn?.press = failedTurn?.press?.releasingHomeFollowUp()
            turnRecovery?.clearUndispatchedRetry(epoch: sessionEpoch)
            actionError = chatCopy(.homeFollowUpRemovedRetry)
        } else if let id = keptRequests.first?.id {
            updateKeptRequest(id: id) {
                $0.press = $0.press?.releasingHomeFollowUp()
                $0.failureMessage = nil
            }
        }
    }

    /// Send is refused until Dan removes this line or chooses the message again.
    var holdsRefusedHomeFollowUp: Bool {
        homeFollowUp?.awaitsDraft == false && homeFollowUp?.refusal != nil
    }

    /// A Home message never steers a running reply: Send keeps the words, and they go as their own turn once it ends.
    private func armHomeFollowUp(_ followUp: ChatHomeFollowUp) {
        var queued = followUp
        queued.words = composerDraft.value.text
        queued.armed = ChatHomeFollowUp.Armed(
            composer: composerDraft.value, attachmentIDs: pendingAttachments.map(\.id), sessionID: sessionID
        )
        homeFollowUp = queued
        actionError = nil
    }

    /// Shown for as long as a Send is armed, on a rebuilt screen too.
    private var queuedHomeNotice: String? {
        guard let armed = homeFollowUp?.armed else { return nil }
        return chatCopy(armed.attachmentIDs.isEmpty ? .homeFollowUpQueued : .homeFollowUpQueuedFiles)
    }

    /// Deferred, so a Send never starts in the middle of the state change that reported the reply's end.
    private func sendArmedHomeFollowUpIfIdle() {
        guard homeFollowUp?.armed != nil else { return }
        Task { @MainActor [weak self] in self?.sendArmedHomeFollowUp() }
    }

    /// A changed question is cancelled at once. It is sent only by a Chat on screen and loaded that sees no running or
    /// unconfirmed turn, and only while the recovery store still holds this same armed question, so two screens never
    /// send it twice.
    private func sendArmedHomeFollowUp() {
        guard isSessionValid, !lifecycle.isObservationSuspended,
              turnRecovery == nil || turnRecovery?.homeFollowUp(epoch: sessionEpoch) == homeFollowUp,
              // Until History is read this screen only stands where it saw the conversation itself.
              let step = homeFollowUp?.armedStep(
                  composer: composerDraft.value, attachmentIDs: pendingAttachments.map(\.id),
                  sessionID: hasReadHistory ? standingSessionID : sessionID
              ) else { return }
        if step == .send {
            // Only this automatic send waits for a lost reply's end; Dan's own Send does not.
            guard isReadyForHandoff, !lifecycle.isSending, !hasActiveSharedPreAckSubmission,
                  !hasPendingDispatchedSubmission,
                  turnRecovery?.unsettledReply(epoch: sessionEpoch) == nil else { return }
        } else if step == .wait {
            return
        }
        homeFollowUp?.armed = nil
        if step == .send { send() }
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

    /// The conversation a share feeds. While it cannot be identified the share waits, without more reads, until a
    /// message or a History read settles it; Dan is told Jarvis is not receiving it yet.
    private func shareSessionID() async -> String? {
        guard let client, !fixtureMode else { return nil }
        do {
            return try await conversationSessionID(client)
        } catch {
            guard !Task.isCancelled, isSessionValid else { return nil }
            actionError = chatCopy(.shareAwaitsConversation)
        }
        while !Task.isCancelled && isSessionValid {
            if let sessionID {
                if actionError == chatCopy(.shareAwaitsConversation) { actionError = nil }
                return sessionID
            }
            try? await Task.sleep(for: .seconds(1))
        }
        return nil
    }

    /// Keeps sending sampled frames of a live screen share or camera while it lasts, so Jarvis receives a
    /// continuous stream and `watch_for` has a real source. Rate and size are bounded by `LiveFrameStreamer`.
    func startLiveStream(source: VoiceScreenSource, capture: @escaping @Sendable () async -> Data?) {
        stopLiveStream()
        guard let watchClient, !fixtureMode else { return }
        liveStreamTask = Task { [weak self] in
            guard let sessionID = await self?.shareSessionID(), !Task.isCancelled else { return }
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
        liveFrame = nil
        if actionError == chatCopy(.shareAwaitsConversation) { actionError = nil }
    }

    /// Send, Enter and the Home and Search hand-offs all end here. While a reply runs, whoever started it, the typed
    /// text is added to that reply (`addToRunningReply`).
    func send(visualFrame: PendingVisualFrame? = nil) {
        guard canSend else { return }
        if holdsRefusedHomeFollowUp, let refusal = homeFollowUp?.refusal {
            // Never sent without its Home message and never with another: Dan removes it or chooses it again.
            turnNotice = nil
            actionError = message(for: JarvisChatClientError.homeFollowUpRefused(refusal))
            return
        }
        if isSending {
            if let followUp = homeFollowUp, !followUp.awaitsDraft {
                armHomeFollowUp(followUp)
            } else {
                addToRunningReply()
            }
            return
        }
        if composerCarriesRefusedRequest, failedTurn?.visualFrame != nil, visualFrame == nil {
            // The refused request carried a live frame and the share is gone: Send would drop it without a word.
            actionError = chatCopy(.retryFrameUnavailable)
            return
        }
        let submission = sharedDraft?.beginSubmission()
        let press = pressForComposer().sending(homeFollowUp)
        if homeFollowUp?.awaitsDraft == false { homeFollowUp = nil }
        let text = composerDraft.value.consume()
        // The draft a waiting Home message stood beside has gone, so it joins the next question.
        attachHomeFollowUp()
        startTurn(text: text, attachments: pendingAttachments, visualFrame: visualFrame,
                  draftRevision: composerDraft.value.revision, submission: submission, press: press)
    }

    private var composerCarriesRefusedRequest: Bool {
        guard let turn = failedTurn else { return false }
        return ChatSteeringContinuationPolicy.composerCarriesRefusedRequest(
            composerText: composerDraft.value.text,
            composerRevision: composerDraft.value.revision,
            requestText: turn.text,
            restoredRevision: turn.restoredDraftRevision
        )
    }

    /// Adds the typed text to the reply that is running, mine or another device's: the turn shown now, or, before the
    /// server has accepted this phone's own request, that request's turn. The text leaves the composer at once, so a
    /// second press has nothing to repeat. A reply that ends or changes first gives the text back; it is never started
    /// as a request of its own.
    private func addToRunningReply() {
        switch ChatSteeringContinuationPolicy.steerAvailability(
            composerCarriesRefusedRequest: composerCarriesRefusedRequest,
            hasPendingAttachments: !pendingAttachments.isEmpty
        ) {
        case .steer:
            actionError = nil
            dismissTurnNotice()
            steer(intent: .steerRunningTurn, explicitTurnMessageID: activeMessageID)
        case .needsOwnText:
            // Replaces the refusal text, which would otherwise hide this guidance. Retry stays available.
            actionError = nil
            turnNotice = chatCopy(.steerNeedsOwnText)
        case .needsTextOnly:
            actionError = nil
            turnNotice = chatCopy(.steerNeedsTextOnly)
        }
    }

    /// Words handed over from Home or Search. A draft the owner has not sent is never overwritten and never sent along
    /// with them, and neither is a reply that is running: the policy either frees the composer for an at-once send,
    /// sends the words apart beside an unsent draft, or, while a reply runs, keeps them as a request of their own for
    /// Retry. A plus action that opened Chat to compose takes the composer only when it is free (no words, no files) or
    /// still exactly as this hand-off left it (see `ChatHandoffClaim`): never because the words read the same. Beside
    /// any other draft the choice still runs, but it adds nothing to that draft: its words, if any, are kept as a
    /// request of their own and its files join that request, so the new message and the draft never share a Send.
    /// `sendsAtOnce` is false for a plus action, and `choiceUsesComposer` false for live video, which never touches the
    /// composer. `keptFrame` is carried with the words when they are kept. Returns the placement so the screen can send
    /// or run the choice when it says to.
    @discardableResult
    func placeHandoff(
        _ text: String, handoffID: UUID, sendsAtOnce: Bool, choiceUsesComposer: Bool = true,
        keptFrame: PendingVisualFrame? = nil
    ) -> ChatSteeringContinuationPolicy.HandoffPlacement {
        let attachmentIDs = pendingAttachments.map(\.id)
        let earlier = handoffClaim?.standing(
            handoffID: handoffID, composer: composerDraft.value, attachmentIDs: attachmentIDs
        ) ?? .none
        let placement = ChatSteeringContinuationPolicy.handoffPlacement(
            incoming: text,
            composerText: composerDraft.value.text,
            hasPendingAttachments: !pendingAttachments.isEmpty,
            replyRunning: isSending,
            sendsAtOnce: sendsAtOnce,
            choiceUsesComposer: choiceUsesComposer,
            earlier: earlier
        )
        plusChoice = nil
        switch placement {
        case .nothingToPlace:
            // A plus action with no words still opens its picker for a composer that is free; the files then join it.
            if !sendsAtOnce, choiceUsesComposer, earlier != .changed,
               ChatSteeringContinuationPolicy.composerIsFree(
                   composerText: composerDraft.value.text, hasPendingAttachments: !pendingAttachments.isEmpty
               ) {
                bindComposer(toHandoff: handoffID, plusChoice: true)
            }
        case .sendApart, .keepApart:
            break
        case .sendAtOnce:
            holdBackHomeFollowUp()
            composerDraft.value.replace(with: text)
            bindComposer(toHandoff: handoffID, plusChoice: false)
        case .holdInComposer(let held):
            if held != composerDraft.value.text { holdBackHomeFollowUp() }
            composerDraft.value.replace(with: held)
            bindComposer(toHandoff: handoffID, plusChoice: !sendsAtOnce && choiceUsesComposer)
        case .keepApartWithChoice:
            actionError = nil
            turnNotice = chatCopy(.handoffPlusApart)
            var requestID: UUID?
            if isSessionValid, ChatSteeringContinuationPolicy.keptRequestIsSendable(text: text) {
                requestID = keepRequest(PendingDispatchedSubmission(
                    sessionID: sessionID, text: text, attachments: [], visualFrame: keptFrame,
                    draftRevision: nil, priorServerMessageIDs: []
                ))
            }
            plusChoice = .apart(handoffID: handoffID, requestID: requestID)
        }
        return placement
    }

    private func bindComposer(toHandoff handoffID: UUID, plusChoice withChoice: Bool) {
        let claim = ChatHandoffClaim(
            handoffID: handoffID, composer: composerDraft.value, attachmentIDs: pendingAttachments.map(\.id)
        )
        handoffClaim = claim
        if withChoice { plusChoice = .composerBound(claim: claim) }
    }

    /// Sends handed-over words as a request of their own beside an unsent draft. The composer text, its attachments
    /// and the shared draft are not touched, so the draft is still there afterwards, and a failed send comes back
    /// through Retry. When a turn cannot start right now the words are kept as a request of their own instead, never
    /// added to the draft and never dropped.
    func sendHandoffApart(_ text: String, visualFrame: PendingVisualFrame? = nil) {
        guard isSessionValid, !fixtureTurnUnavailable, !hasActiveSharedPreAckSubmission, !isSending else {
            keepHandoffApart(text, visualFrame: visualFrame)
            return
        }
        startTurn(text: text, attachments: [], visualFrame: visualFrame, draftRevision: nil)
    }

    /// Keeps handed-over words as a request of their own. Nothing is sent, and the composer, its attachments, the
    /// shared draft and any other kept request are not touched. A frame is carried only for its source: Retry takes a
    /// new frame from that share, never the stored picture. False when nothing was kept, so a caller can fall back.
    @discardableResult
    func keepHandoffApart(_ text: String, visualFrame: PendingVisualFrame? = nil) -> Bool {
        keepHandoffRequest(text, visualFrame: visualFrame, voicePress: nil) != nil
    }

    /// Only a loaded Chat on screen with no running, unaccepted or unconfirmed turn takes a waiting request, and the
    /// take removes it, so it never goes twice.
    private func sendWaitingRequest() {
        guard isSessionValid, !lifecycle.isObservationSuspended, isReadyForHandoff, !lifecycle.isSending,
              !hasActiveSharedPreAckSubmission, !hasPendingDispatchedSubmission,
              sessionID != nil || hasReadHistory || turnRecovery?.chatSessionID(epoch: sessionEpoch) != nil,
              let next = turnRecovery?.takeWaitingRequest(epoch: sessionEpoch) else { return }
        refreshKeptRequests()
        startTurn(text: next.text, attachments: next.attachments, visualFrame: nil, draftRevision: nil,
                  press: next.press, targetSessionID: next.sessionID)
    }

    /// Deferred, so a send never starts in the middle of the state change that reported the reply's end.
    private func sendWaitingRequestIfIdle() {
        guard currentKeptRequests.contains(where: \.sendsWhenIdle) else { return }
        Task { @MainActor [weak self] in self?.sendWaitingRequest() }
    }

    /// A question that goes by itself once the running reply ends: Mail's, or an armed Home question.
    private var hasQuestionAfterReply: Bool {
        homeFollowUp?.armed != nil || currentKeptRequests.contains(where: \.sendsWhenIdle)
    }

    /// Who this Chat is, taken at the moment a call is started from it: the signed-in session and this conversation.
    /// Nil when the session is not usable or no conversation exists yet, so nothing is ever inferred later.
    func voiceLaunchOrigin() -> VoiceHeldPress.LaunchOrigin? {
        guard isSessionValid, !fixtureMode else { return nil }
        return VoiceHeldPress.LaunchOrigin(epoch: sessionEpoch, chatSessionID: standingSessionID)
    }

    /// Keeps one typed Voice press whose outcome is unknown, apart, together with who it went out as, so the owner's
    /// History can name exactly it. Its target is the Chat the call was launched from, when the press recorded one in
    /// this signed-in session. A call from anywhere else (Home, an Intent, CarPlay) has none, and the press is never
    /// given the Chat that happens to be open now: the owner's explicit choice to send it again decides that. It is
    /// never the Voice session, which Chat cannot post to. Nothing is sent. Nil when nothing was kept, so a caller can
    /// fall back.
    @discardableResult
    private func keepVoicePressApart(_ press: VoiceTypedHandoff.Press) -> UUID? {
        keepHandoffRequest(press.text, visualFrame: nil, voicePress: press.held)
    }

    private func keepHandoffRequest(
        _ text: String, visualFrame: PendingVisualFrame?, voicePress: VoiceHeldPress?, press: ChatHeldPress? = nil
    ) -> UUID? {
        guard isSessionValid, ChatSteeringContinuationPolicy.keptRequestIsSendable(text: text) else { return nil }
        return keepRequest(PendingDispatchedSubmission(
            sessionID: voicePress == nil ? sessionID : voicePress?.originChatSessionID(epoch: sessionEpoch),
            text: text, attachments: [], visualFrame: visualFrame,
            draftRevision: nil, priorServerMessageIDs: [],
            failureMessage: voicePress == nil ? nil : chatCopy(.keptVoiceCheck), press: press, voicePress: voicePress
        ))
    }

    @discardableResult
    private func keepRequest(_ payload: PendingDispatchedSubmission) -> UUID? {
        let id: UUID?
        if let turnRecovery {
            id = turnRecovery.keepRequest(payload, epoch: sessionEpoch)
        } else {
            id = localKeptRequests.keep(payload)
        }
        refreshKeptRequests()
        return id
    }

    /// Keeps a request whose storage was never proven, whole, in the recovery owner (its press id and attempts, its
    /// session, its files and its frame source), so it survives a rebuilt screen and model and is never sent again by
    /// itself. It never goes back into the composer, so it is never a shared draft that Windows shows as unsent, and
    /// what the owner types or attaches meanwhile is not touched. `fromPending` settles the unconfirmed slot in the
    /// same step, so only the first resolver keeps it.
    private func keepUnprovenRequest(
        _ request: PendingDispatchedSubmission, notice: JarvisChatLocalizationKey, fromPending: Bool = false
    ) {
        let kept = PendingDispatchedSubmission(
            sessionID: request.sessionID, text: request.text, attachments: request.attachments,
            uploadedAttachmentIDs: request.uploadedAttachmentIDs, visualFrame: request.visualFrame,
            draftRevision: nil, priorServerMessageIDs: [], failureMessage: chatCopy(notice), press: request.press
        )
        if fromPending, let turnRecovery {
            _ = turnRecovery.keepPendingSubmissionApart(kept, epoch: sessionEpoch)
            refreshKeptRequests()
        } else {
            keepRequest(kept)
        }
    }

    /// Changes a kept request where it stands, so it keeps its turn in line. False once it is gone.
    @discardableResult
    private func updateKeptRequest(id: UUID, _ change: (inout PendingDispatchedSubmission) -> Void) -> Bool {
        let changed: Bool
        if let turnRecovery {
            changed = turnRecovery.updateKeptRequest(id: id, epoch: sessionEpoch, change)
        } else {
            changed = localKeptRequests.update(id: id, change)
        }
        refreshKeptRequests(force: true)
        return changed
    }

    private func releaseKeptRequest(id: UUID) {
        if let turnRecovery {
            _ = turnRecovery.releaseKeptRequest(id: id, epoch: sessionEpoch)
        } else {
            localKeptRequests.release(id: id)
        }
        refreshKeptRequests()
    }

    private func refreshKeptRequests(force: Bool = false) {
        let current = currentKeptRequests
        guard force || current.map(\.id) != keptRequests.map(\.id) else { return }
        keptRequests = current
    }

    /// What Retry would send: the failed request when there is one, otherwise the oldest kept request. Only one at a
    /// time, so two requests are never joined; the next one comes up when this one is retried or dismissed.
    private var retryCandidate: FailedTurn? {
        if let failedTurn { return failedTurn }
        guard let kept = keptRequests.first?.payload else { return nil }
        return FailedTurn(
            text: kept.text, attachments: kept.attachments, visualFrame: kept.visualFrame, press: kept.press,
            sessionID: kept.sessionID
        )
    }

    var hasRetryCandidate: Bool { retryCandidate != nil }

    /// The email that request is about, so the screen can name it beside words that read the same.
    var retrySelection: JarvisMailSelection? { isSessionValid ? retryCandidate?.press?.mailSelection : nil }

    /// True when Retry would send a kept request, a message that is apart from the draft and from any failed request.
    var retryCandidateIsKept: Bool { failedTurn == nil && !keptRequests.isEmpty }

    /// The message Retry would send, shown when the composer does not already carry it, so a request that waits apart
    /// from the draft is never invisible.
    var retryPreview: String? {
        guard isSessionValid, let candidate = retryCandidate else { return nil }
        if failedTurn != nil, composerCarriesRefusedRequest { return nil }
        return candidate.text.isEmpty ? nil : candidate.text
    }

    /// Why a kept request is there, for as long as it is the one Retry would send. It sits beside the notice for the
    /// reply or the draft and never replaces it. A request without words says what it needs, because Chat sends no
    /// message without them.
    var keptRequestNotice: String? {
        guard isSessionValid, retryCandidateIsKept, let kept = keptRequests.first?.payload else { return nil }
        guard ChatSteeringContinuationPolicy.keptRequestIsSendable(text: kept.text) else {
            return chatCopy(.keptRequestNeedsWords)
        }
        if let reason = kept.failureMessage, !reason.isEmpty { return reason }
        return chatCopy(isSending ? .keptRequestWaits : .keptRequestApart)
    }

    /// The files of the request kept apart that Retry would send, so they show as an unsent preview of their own beside
    /// the composer's and are never taken for the draft's.
    var keptRequestAttachments: [PendingChatAttachment] {
        guard isSessionValid, retryCandidateIsKept else { return [] }
        return keptRequests.first?.payload.attachments ?? []
    }

    /// True for the request kept apart that has files but no words and could join a message of its own: the composer
    /// is free, so nothing of the owner's is there to meet it. Never offered beside a draft, and never done for them.
    var canAddKeptRequestToMessage: Bool {
        guard isSessionValid, retryCandidateIsKept, let kept = keptRequests.first?.payload else { return false }
        return !kept.attachments.isEmpty
            && !ChatSteeringContinuationPolicy.keptRequestIsSendable(text: kept.text)
            && ChatSteeringContinuationPolicy.composerIsFree(
                composerText: composerDraft.value.text, hasPendingAttachments: !pendingAttachments.isEmpty
            )
    }

    /// The owner's explicit move of a files-only kept request into the free composer, where it becomes the start of a
    /// message they write. It is released from the kept list in the same step, so it can exist in only one place, and
    /// nothing is sent.
    func addKeptRequestToMessage() {
        guard canAddKeptRequestToMessage, let kept = keptRequests.first else { return }
        releaseKeptRequest(id: kept.id)
        plusChoice = nil
        pendingAttachments = kept.payload.attachments
        actionError = nil
    }

    /// Everything the banner above the composer says: the reason that matters most (an error or a notice), then why
    /// Retry waits, then why a request is kept apart. Nil when there is nothing to say.
    var composerBannerText: String? {
        let lead = actionError ?? turnNotice
        let queued = queuedHomeNotice
        let kept = keptRequestNotice
        let behind = keptBehindNotice
        guard lead != nil || queued != nil || kept != nil || behind != nil else { return nil }
        return [lead, queued, retryHoldNotice, kept, behind].compactMap { $0 }.joined(separator: " ")
    }

    /// Only the first kept request shows in full, so the others say how many wait behind it. They come up in order,
    /// one at a time, as each is retried or dismissed.
    var keptBehindNotice: String? {
        guard isSessionValid else { return nil }
        let count = ChatSteeringContinuationPolicy.keptBehindCount(kept: keptRequests.count, retryIsForKept: retryCandidateIsKept)
        return JarvisChatLocalization.keptBehindNotice(count: count, language: appLanguage)
    }

    /// Drops the oldest kept request when the owner chooses to. A failed request has its own Dismiss.
    func dismissKeptRequest() {
        guard failedTurn == nil, let id = keptRequests.first?.id else { return }
        releaseKeptRequest(id: id)
    }

    /// Retry is available once no reply runs, and the refused request stays whole until then. While a reply runs it
    /// waits behind that same reply, once, only when the server confirmed this exact request was refused as busy under
    /// the shared idempotency key. Any other failure, a bare 409 and a lookup that merely found a reply included, waits
    /// for the reply to end, so a request whose acceptance is unknown is never replayed beside another reply. A kept
    /// request is never refused, so it always waits for the reply to end.
    var canRetryFailedTurn: Bool {
        guard isSessionValid, let turn = retryCandidate, !hasActiveSharedPreAckSubmission else { return false }
        // The server would refuse the same Home message again: Dan removes it or chooses it again first.
        if turn.press?.homeFollowUp?.refusal != nil { return false }
        // A waiting question sends itself once Chat is free; sending it earlier could open a second conversation.
        if retryCandidateIsKept, keptRequests.first?.sendsWhenIdle == true { return false }
        if retryCandidateIsKept, !ChatSteeringContinuationPolicy.keptRequestIsSendable(text: turn.text) { return false }
        return retryAvailability(for: turn) != .afterReplyEnds
    }

    /// True when Retry would wait behind the running reply instead of sending now.
    var retryWaitsForRunningTurn: Bool {
        isSending && canRetryFailedTurn
    }

    /// Why Retry is not available yet. It follows the reply, so it is gone the moment the reply ends and Retry opens.
    /// A kept request says so in its own notice.
    var retryHoldNotice: String? {
        guard isSessionValid, let turn = failedTurn, retryAvailability(for: turn) == .afterReplyEnds else { return nil }
        return chatCopy(.retryWhenReplyEnds)
    }

    private func retryAvailability(for turn: FailedTurn) -> ChatSteeringContinuationPolicy.RetryAvailability {
        ChatSteeringContinuationPolicy.retryAvailability(
            replyRunning: isSending,
            refusal: client == nil ? nil : turn.busyRefusal,
            currentSessionID: sessionID,
            runningTurn: lifecycle.activeTurn,
            isSessionValid: isSessionValid
        )
    }

    /// A request that carried a live frame never sends the stored picture again: it takes a new frame from the share
    /// it came from, or stays whole with the owner when that share is gone.
    private enum CarriedFrameResolution {
        case none
        case fresh(PendingVisualFrame)
        case unavailable
    }

    private func resolveCarriedFrame(_ carried: PendingVisualFrame?) -> CarriedFrameResolution {
        let fresh = carried == nil ? nil : liveFrame?()
        switch ChatSteeringContinuationPolicy.carriedFrame(
            carried: carried?.source, fresh: fresh?.source, carriedShare: carried?.share, freshShare: fresh?.share
        ) {
        case .notCarried: return .none
        case .refreshed: return fresh.map(CarriedFrameResolution.fresh) ?? .unavailable
        case .unavailable: return .unavailable
        }
    }

    /// What a turn that starts now replaces. Retrying the failed request consumes it, and a kept request is released
    /// when its own turn starts; any other new turn leaves both alone, apart from a failed request the composer carries.
    private enum RetrySource {
        case failedTurn
        case kept(UUID)
    }

    /// Retry consumes the restored text, but leaves a different draft alone. It sends exactly one request, the failed
    /// one or else the oldest kept one, and never a second request along with it.
    ///
    /// A kept request from a typed Voice press whose outcome is unproven never sends here: the first tap only checks it
    /// (`checkKeptVoicePress`). Chat cannot replay a Voice press, and an unknown outcome is never turned into a new
    /// message with a new id by Retry. Sending its words again is the owner's own separate choice
    /// (`sendKeptVoicePressAsNew`), also available once the server itself said the press was never handed to the model.
    func retryFailedTurn() {
        if keptVoicePressNeedsCheck {
            checkKeptVoicePress()
            return
        }
        performRetry()
    }

    /// The kept typed Voice press that is next in line, when no failed request comes before it.
    private var keptVoicePress: PendingDispatchedSubmission? {
        guard isSessionValid, failedTurn == nil, let kept = keptRequests.first?.payload, kept.voicePress != nil else {
            return nil
        }
        return kept
    }

    /// True while the next kept request is a typed Voice press that the server has not said was never handed to the
    /// model. Its Retry is a check, never a send.
    var keptVoicePressNeedsCheck: Bool {
        keptVoicePress.map { !$0.voiceNeverHandedToModel } ?? false
    }

    var keptVoicePressIsNext: Bool { keptVoicePress != nil }

    /// One look at a time: a second tap while it runs does nothing extra. A read of the owner's own records, it works
    /// while a reply runs too.
    var canCheckKeptVoicePress: Bool { keptVoicePressNeedsCheck && !isCheckingKeptVoicePress && client != nil }

    /// The owner's explicit choice to send the words of a kept Voice press again, as a new message under a new id, to the
    /// conversation named on the button. Never the Retry of the press itself, and never automatic. Off while a look at
    /// it runs, so the result is known first, and while a reply runs.
    var canSendKeptVoicePressAsNew: Bool {
        keptVoicePressIsNext && !isCheckingKeptVoicePress && canRetryFailedTurn
    }

    /// Where Send again would post: the Chat the call was launched from when the press recorded one, otherwise the Chat
    /// that is open. The button names it, so it is never a surprise.
    var keptVoicePressTargetsEarlierChat: Bool {
        guard let target = keptVoicePress?.sessionID else { return false }
        return target != standingSessionID
    }

    var keptVoicePressSendAgainTitle: String {
        chatCopy(keptVoicePressTargetsEarlierChat ? .keptVoiceSendNewEarlier : .keptVoiceSendNewHere)
    }

    func sendKeptVoicePressAsNew() {
        guard canSendKeptVoicePressAsNew else { return }
        performRetry()
    }

    func checkKeptVoicePress() {
        guard canCheckKeptVoicePress else { return }
        checkKeptVoicePresses(explicit: true)
    }

    private func performRetry() {
        guard canRetryFailedTurn, let turn = retryCandidate else { return }
        let source: RetrySource
        if failedTurn == nil, let keptID = keptRequests.first?.id {
            source = .kept(keptID)
        } else {
            source = .failedTurn
            if isSending {
                queueRetryBehindRunningTurn(turn)
                return
            }
        }
        let frame: PendingVisualFrame?
        switch resolveCarriedFrame(turn.visualFrame) {
        case .none: frame = nil
        case .fresh(let fresh): frame = fresh
        case .unavailable:
            actionError = chatCopy(.retryFrameUnavailable)
            return
        }
        var draftRevision: UUID?
        var submission: JarvisSharedChatDraft.Submission?
        if composerCarriesRefusedRequest {
            submission = sharedDraft?.beginSubmission()
            _ = composerDraft.value.consume()
            composerPressClaim = nil
            if turn.press?.homeFollowUp?.ref == homeFollowUp?.ref { homeFollowUp = nil }
            draftRevision = composerDraft.value.revision
        }
        startTurn(
            text: turn.text, attachments: turn.attachments, visualFrame: frame, draftRevision: draftRevision,
            submission: submission, retrying: source, press: turn.press, targetSessionID: turn.sessionID
        )
    }

    /// The owner's Retry while the reply that refused this request still runs. The whole request (text, attachments
    /// and live frame) waits for that reply and then starts its own turn once. It is never steered into the reply.
    /// The failed copy is released in the same step, so Retry and Send cannot send it a second time, and it comes back
    /// whole if the wait ends without the request starting.
    private func queueRetryBehindRunningTurn(_ turn: FailedTurn) {
        var draftRevision: UUID?
        var submission: JarvisSharedChatDraft.Submission?
        if composerCarriesRefusedRequest {
            submission = sharedDraft?.beginSubmission()
            _ = composerDraft.value.consume()
            composerPressClaim = nil
            if turn.press?.homeFollowUp?.ref == homeFollowUp?.ref { homeFollowUp = nil }
            draftRevision = composerDraft.value.revision
        }
        let queuedIDs = Set(turn.attachments.map(\.id))
        pendingAttachments.removeAll { queuedIDs.contains($0.id) }
        failedTurn = nil
        actionError = nil
        turnRecovery?.clearUndispatchedRetry(epoch: sessionEpoch)
        enqueueFollowUp(
            text: turn.text, attachments: turn.attachments, visualFrame: turn.visualFrame,
            draftRevision: draftRevision, submission: submission, intent: .newTurnAfterRunningTurn,
            press: turn.press
        )
    }

    /// A failed request that only Retry holds (the composer does not carry it) outlives the next turn: sending the
    /// original draft never costs a hand-off that failed beside it. It is kept as its own request and comes back through
    /// Retry. A failed request the composer carries is the owner's text again, so the new turn replaces it, and the
    /// failed request being retried is consumed by that retry. A kept request is released as its turn starts.
    private func settleFailedRequest(startedBy retrying: RetrySource?) {
        if case .kept(let id) = retrying { releaseKeptRequest(id: id) }
        defer { failedTurn = nil }
        guard retrying == nil, let failed = failedTurn,
              ChatSteeringContinuationPolicy.failedRequestFate(
                  restoredIntoComposer: failed.restoredDraftRevision != nil
              ) == .keepApart else { return }
        keepRequest(PendingDispatchedSubmission(
            sessionID: failed.sessionID ?? sessionID, text: failed.text, attachments: failed.attachments,
            visualFrame: failed.visualFrame, draftRevision: nil, priorServerMessageIDs: [],
            press: failed.press
        ))
    }

    private func startTurn(
        text: String,
        attachments: [PendingChatAttachment],
        visualFrame: PendingVisualFrame?,
        draftRevision: UUID?,
        submission: JarvisSharedChatDraft.Submission? = nil,
        queuedAfterRefusal: Bool = false,
        retrying: RetrySource? = nil,
        press: ChatHeldPress? = nil,
        targetSessionID: String? = nil
    ) {
        guard isSessionValid, !lifecycle.isSending, !hasActiveSharedPreAckSubmission else {
            sharedDraft?.finish(submission, acceptedRevision: nil)
            return
        }
        settleFailedRequest(startedBy: retrying)
        replyTarget = nil
        retryReplyTarget = nil
        replyFocusRequest = nil
        resumeTask?.cancel()
        resumeTask = nil
        if fixtureMode { fixtureTurnUsed = true }
        let token = lifecycle.beginSubmission(sessionID: targetSessionID ?? sessionID)
        // A new request never settles the unconfirmed one before it. That one may be stored, so it is kept apart whole
        // instead of being dropped; the history releases it once it names that request.
        if let unresolved = pendingDispatchedSubmission ?? turnRecovery?.pendingSubmission(epoch: sessionEpoch) {
            keepUnprovenRequest(unresolved, notice: ChatHeldPress.unprovenCopyKey(placement: .keptApart), fromPending: true)
        }
        pendingDispatchedSubmission = nil
        turnRecovery?.clearRememberedTurn(epoch: sessionEpoch)
        turnRecovery?.clearPendingSubmission(epoch: sessionEpoch)
        turnRecovery?.clearUndispatchedRetry(epoch: sessionEpoch)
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
        resetTurnActivities()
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
        if let headline = press?.homeFollowUp?.headline { homeQuotes[optimisticID] = headline }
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
        activePreAckSubmissionID = submissionRegistrationID
        let recovery = turnRecovery
        let epoch = sessionEpoch
        let task = Task {
            defer {
                recovery?.endSubmissionTask(id: submissionRegistrationID, epoch: epoch)
            }
            await self.sendTurn(
                token: token,
                submissionRegistrationID: submissionRegistrationID,
                text: text,
                attachments: attachments,
                visualFrame: visualFrame,
                draftRevision: draftRevision,
                submission: submission,
                queuedAfterRefusal: queuedAfterRefusal,
                press: press,
                targetSessionID: targetSessionID
            )
        }
        recovery?.beginPreAckSubmission(id: submissionRegistrationID, epoch: epoch, task: task)
        sendTask = task
    }

    /// The composer stays active while Jarvis answers, and Send adds to the running turn. A steer carries
    /// `explicitTurnMessageID`, the reply that was running at the press, mine or another device's; before this phone's
    /// own request is accepted there is none yet and the steer waits for it. It posts only while that turn is still
    /// the one running and is never restarted as a request of its own: its text goes back to the composer instead.
    /// A new request the server confirmed as a busy collision uses `.newTurnAfterRunningTurn`: it never posts to the
    /// steering endpoint and starts its own turn after the running one, so it is never a correction.
    private func steer(
        intent: ChatSteeringContinuationPolicy.FollowUpIntent,
        explicitTurnMessageID: String? = nil
    ) {
        guard isSessionValid else { return }
        guard client != nil else {
            actionError = JarvisChatLocalization.string(.followUpUnavailable, language: appLanguage)
            return
        }
        let submission = sharedDraft?.beginSubmission()
        let press = pressForComposer()
        if press.homeFollowUp?.ref == homeFollowUp?.ref { homeFollowUp = nil }
        let text = composerDraft.value.consume()
        attachHomeFollowUp()
        enqueueFollowUp(
            text: text, attachments: [], visualFrame: nil,
            draftRevision: intent == .steerRunningTurn ? nil : composerDraft.value.revision,
            submission: submission, intent: intent, explicitTurnMessageID: explicitTurnMessageID,
            press: press
        )
    }

    /// Puts a follow-up in line. A steer waits only for earlier steers and joins the running turn, so a correction typed
    /// later is never held back by a queued request. A queued whole request waits for the running turn, starts its own
    /// turn once, and frees the line when that turn is accepted, not when it ends.
    private func enqueueFollowUp(
        text: String,
        attachments: [PendingChatAttachment],
        visualFrame: PendingVisualFrame?,
        draftRevision: UUID?,
        submission: JarvisSharedChatDraft.Submission?,
        intent: ChatSteeringContinuationPolicy.FollowUpIntent,
        explicitTurnMessageID: String? = nil,
        press: ChatHeldPress? = nil
    ) {
        let followUpID = "local-\(UUID().uuidString)"
        let initialPress = press ?? ChatHeldPress.begin()
        guard let client else {
            sharedDraft?.finish(submission, acceptedRevision: nil)
            let placement = restoreUnsentFollowUp(
                text: text, attachments: attachments, visualFrame: visualFrame,
                draftRevision: draftRevision, sessionID: sessionID, intent: intent, press: initialPress
            )
            actionError = followUpUnavailableCopy(placement)
            return
        }
        addOrReplace(JarvisChatRow(
            id: followUpID, role: .dan, text: text, at: ISO8601DateFormatter().string(from: Date()),
            pending: attachments
        ))
        let originalTurn = sendTask
        let accepted = acceptedTurnID
        let knownRoot = explicitTurnMessageID ?? activeMessageID
        let pinnedSessionID = sessionID
        let enqueued = steeringQueue.enqueue(kind: intent.queueKind) { [weak self] previous in
            guard let self else { return }
            var transferred = false
            defer {
                if !transferred { self.sharedDraft?.finish(submission, acceptedRevision: nil) }
            }
            await previous?.value
            guard ChatSteeringContinuationPolicy.canContinue(
                taskCancelled: Task.isCancelled,
                isSessionValid: self.isSessionValid
            ), !self.steeringQueue.originalTurnFailedWithAuthInvalidation else {
                self.removeMessages(ids: [followUpID])
                return
            }
            var revision: Int?
            var postedSteer: PostedSteer?
            var held = initialPress
            do {
                let rootID: String?
                if let knownRoot { rootID = knownRoot } else { rootID = await accepted?.value }
                guard ChatSteeringContinuationPolicy.canContinue(
                    taskCancelled: Task.isCancelled,
                    isSessionValid: self.isSessionValid
                ), !self.steeringQueue.originalTurnFailedWithAuthInvalidation else {
                    self.removeMessages(ids: [followUpID])
                    return
                }
                if rootID == nil, intent == .steerRunningTurn {
                    // The request this was typed to was never accepted. Let its own failure settle first, and keep its
                    // notice.
                    await originalTurn?.value
                    guard ChatSteeringContinuationPolicy.canContinue(
                        taskCancelled: Task.isCancelled,
                        isSessionValid: self.isSessionValid
                    ), !self.steeringQueue.originalTurnFailedWithAuthInvalidation else {
                        self.removeMessages(ids: [followUpID])
                        return
                    }
                    self.removeMessages(ids: [followUpID])
                    let placement = self.restoreUnsentFollowUp(
                        text: text, attachments: attachments, visualFrame: visualFrame,
                        draftRevision: draftRevision, sessionID: pinnedSessionID, intent: intent, press: held
                    )
                    if self.actionError == nil { self.actionError = self.followUpUnavailableCopy(placement) }
                    return
                }
                guard let rootID, let currentSessionID = self.sessionID else { throw JarvisChatClientError.streamEnded }
                // A queued new request stays pinned to the session that refused it, even if another turn was adopted.
                // An explicit steer stays pinned to the session of the reply the owner chose.
                let expectedSessionID = intent == .steerRunningTurn && explicitTurnMessageID == nil
                    ? currentSessionID : (pinnedSessionID ?? currentSessionID)
                revision = await self.sharedDraft?.revision(for: submission)
                guard ChatSteeringContinuationPolicy.canContinue(
                    taskCancelled: Task.isCancelled,
                    isSessionValid: self.isSessionValid
                ), !self.steeringQueue.originalTurnFailedWithAuthInvalidation else {
                    self.removeMessages(ids: [followUpID])
                    return
                }
                if (explicitTurnMessageID == nil || currentSessionID == pinnedSessionID),
                   ChatSteeringContinuationPolicy.shouldPostSteer(
                    intent: intent,
                    visibleTurnMessageID: rootID,
                    activeTurnMessageID: self.activeMessageID
                ) {
                    // From here the server may store the message without the phone ever hearing back.
                    held = held.posted(.init(kind: .steer, sessionID: expectedSessionID, targetTurnID: rootID))
                    postedSteer = PostedSteer(
                        sessionID: expectedSessionID,
                        turnMessageID: rootID,
                        text: text,
                        priorMessageIDs: Set(self.messages.filter {
                            $0.sessionID != "local" && $0.sessionID == expectedSessionID
                        }.map(\.id))
                    )
                    let saved = try await client.steerTurn(
                        sessionId: expectedSessionID,
                        text: text,
                        turnId: rootID,
                        draftRevision: revision,
                        submissionId: held.id
                    )
                    postedSteer = nil
                    if let saved {
                        guard ChatSteeringContinuationPolicy.canContinue(
                            taskCancelled: Task.isCancelled,
                            isSessionValid: self.isSessionValid
                        ), !self.steeringQueue.originalTurnFailedWithAuthInvalidation else {
                            self.removeMessages(ids: [followUpID])
                            return
                        }
                        self.sharedDraft?.finish(submission, acceptedRevision: revision)
                        self.turnMessageIDs.insert(saved.id)
                        self.removeMessages(ids: [followUpID])
                        self.addOrReplace(JarvisChatRow(saved))
                        return
                    }
                }
                if !intent.mayStartAsNewRequest {
                    // The reply the owner chose to steer is gone or changed. Steering it was the owner's explicit act,
                    // so it is never sent again as a request of its own: the text goes back to the composer, or waits
                    // apart when the composer holds something newer.
                    self.removeMessages(ids: [followUpID])
                    let placement = self.restoreUnsentFollowUp(
                        text: text, attachments: attachments, visualFrame: visualFrame,
                        draftRevision: draftRevision, sessionID: pinnedSessionID, intent: intent, press: held
                    )
                    self.actionError = self.followUpUnavailableCopy(placement)
                    return
                }
                // A definite refusal at the end of the stream means the server never saved this text.
                // Submit it as the next message in the same conversation once the original reply settles.
                await originalTurn?.value
                guard ChatSteeringContinuationPolicy.canContinue(
                    taskCancelled: Task.isCancelled,
                    isSessionValid: self.isSessionValid
                ), !self.steeringQueue.originalTurnFailedWithAuthInvalidation else {
                    self.removeMessages(ids: [followUpID])
                    return
                }
                if ChatSteeringContinuationPolicy.shouldRestartAsNextTurn(
                    taskCancelled: Task.isCancelled,
                    isSessionValid: self.isSessionValid,
                    currentSessionID: self.sessionID,
                    expectedSessionID: expectedSessionID,
                    isSending: self.isSending,
                    hasActiveSharedPreAckSubmission: self.hasActiveSharedPreAckSubmission,
                    originalTurnFailedWithAuthInvalidation: self.steeringQueue.originalTurnFailedWithAuthInvalidation
                ) {
                    // The frame the request carried was taken before the wait, so it is never sent as it was: it is
                    // refreshed from the share it came from, or the whole request goes back to the owner.
                    let frame: PendingVisualFrame?
                    switch self.resolveCarriedFrame(visualFrame) {
                    case .none: frame = nil
                    case .fresh(let fresh): frame = fresh
                    case .unavailable:
                        self.removeMessages(ids: [followUpID])
                        self.actionError = self.chatCopy(.retryFrameUnavailable)
                        self.restoreUnsentFollowUp(
                            text: text, attachments: attachments, visualFrame: visualFrame,
                            draftRevision: draftRevision, sessionID: pinnedSessionID, intent: intent, press: held
                        )
                        return
                    }
                    self.removeMessages(ids: [followUpID])
                    transferred = true
                    // A refused new request gets one automatic place in line; meeting another running turn leaves it
                    // with the owner instead of queueing again.
                    self.startTurn(
                        text: text, attachments: attachments, visualFrame: frame,
                        draftRevision: draftRevision, submission: submission,
                        queuedAfterRefusal: intent == .newTurnAfterRunningTurn,
                        press: held
                    )
                    if intent == .newTurnAfterRunningTurn {
                        // Acceptance frees the line: a correction typed to this turn must not wait for its whole answer.
                        let acceptance = self.acceptedTurnID
                        _ = await acceptance?.value
                    } else {
                        await self.sendTask?.value
                    }
                    return
                }
            } catch {
                self.removeMessages(ids: [followUpID])
                if ChatSteeringContinuationPolicy.isAuthInvalidationError(error) {
                    self.handleSessionInvalidation(authFailure: true)
                    return
                }
                guard ChatSteeringContinuationPolicy.shouldRestoreDraftAfterFailure(
                    taskCancelled: Task.isCancelled,
                    isSessionValid: self.isSessionValid,
                    error: error,
                    originalTurnFailedWithAuthInvalidation: self.steeringQueue.originalTurnFailedWithAuthInvalidation
                ) else {
                    return
                }
                if let receipt = (error as? JarvisChatClientError)?.submissionReceipt {
                    // The server had already stored this exact press. That proves storage only: nothing is sent again.
                    await self.settleSubmissionReceived(
                        receipt,
                        request: PendingDispatchedSubmission(
                            sessionID: pinnedSessionID,
                            text: text,
                            attachments: attachments,
                            visualFrame: visualFrame,
                            draftRevision: draftRevision,
                            priorServerMessageIDs: [],
                            press: held
                        ),
                        submission: submission,
                        acceptedRevision: revision,
                        registrationID: nil,
                        steering: intent
                    )
                    return
                }
                if (error as? JarvisChatClientError)?.isSubmissionConflict == true {
                    self.keepUnprovenSubmission(
                        request: PendingDispatchedSubmission(
                            sessionID: pinnedSessionID,
                            text: text,
                            attachments: attachments,
                            visualFrame: visualFrame,
                            draftRevision: draftRevision,
                            priorServerMessageIDs: [],
                            press: held
                        ),
                        submission: submission,
                        registrationID: nil,
                        steering: intent
                    )
                    return
                }
                if let refusal = (error as? JarvisChatClientError)?.draftRefusal {
                    // Nothing was stored. The stored message decides whether this correction was already sent; it is
                    // never sent again or queued.
                    await self.settleDraftAlreadySent(
                        refusal,
                        request: PendingDispatchedSubmission(
                            sessionID: pinnedSessionID,
                            text: text,
                            attachments: attachments,
                            visualFrame: visualFrame,
                            draftRevision: draftRevision,
                            priorServerMessageIDs: [],
                            press: held
                        ),
                        submission: submission,
                        acceptedRevision: revision,
                        registrationID: nil,
                        steering: intent
                    )
                    return
                }
                if let posted = postedSteer,
                   ChatSteeringContinuationPolicy.steerPostFate(after: error, posted: true) == .mayHaveBeenStored {
                    // The server stores a steer before it does anything else, so a lost or unreadable answer proves
                    // nothing. The conversation decides; nothing is sent again from a guess.
                    await self.settleUnconfirmedSteer(
                        posted,
                        error: error,
                        request: PendingDispatchedSubmission(
                            sessionID: pinnedSessionID,
                            text: text,
                            attachments: attachments,
                            visualFrame: visualFrame,
                            draftRevision: draftRevision,
                            priorServerMessageIDs: [],
                            press: held
                        ),
                        submission: submission,
                        acceptedRevision: revision,
                        intent: intent
                    )
                    return
                }
                let placement = self.restoreUnsentFollowUp(
                    text: text, attachments: attachments, visualFrame: visualFrame,
                    draftRevision: draftRevision, sessionID: pinnedSessionID, intent: intent, press: held
                )
                if (error as? JarvisChatClientError) == .turnStopping {
                    // The reply is still stopping: nothing was stored and the text is back with the owner, whole.
                    self.actionError = self.chatCopy(ChatSteerEvidencePolicy.stoppingCopyKey(placement: placement))
                    return
                }
                self.actionError = self.failureNotice(error, placement: placement)
                return
            }
            self.removeMessages(ids: [followUpID])
            guard ChatSteeringContinuationPolicy.shouldRestoreDraftAfterFailure(
                taskCancelled: Task.isCancelled,
                isSessionValid: self.isSessionValid,
                originalTurnFailedWithAuthInvalidation: self.steeringQueue.originalTurnFailedWithAuthInvalidation
            ) else {
                return
            }
            let placement = self.restoreUnsentFollowUp(
                text: text, attachments: attachments, visualFrame: visualFrame,
                draftRevision: draftRevision, sessionID: pinnedSessionID, intent: intent, press: held
            )
            self.actionError = self.followUpUnavailableCopy(placement)
        }
        if enqueued == nil {
            sharedDraft?.finish(submission, acceptedRevision: nil)
            removeMessages(ids: [followUpID])
        }
    }

    /// A follow-up the server did not take goes back to the owner whole, and never joins anything the owner holds now.
    /// It returns to the composer only while that is free (no text, no attachments). Otherwise the newer draft and its
    /// files stay exactly as they are and the follow-up is kept apart as a request of its own, which only the owner's
    /// Retry sends, once, as its own message. A whole request that nothing else holds returns as the failed request, so
    /// Retry sends its text, attachments and frame together once, and its text returns to the composer only while the
    /// composer is still the one it was taken from. The result says where it ended up, for the notice.
    @discardableResult
    private func restoreUnsentFollowUp(
        text: String,
        attachments: [PendingChatAttachment],
        visualFrame: PendingVisualFrame?,
        draftRevision: UUID?,
        sessionID: String?,
        intent: ChatSteeringContinuationPolicy.FollowUpIntent,
        press: ChatHeldPress? = nil
    ) -> ChatFailedRequestPlacement {
        if intent == .newTurnAfterRunningTurn, failedTurn == nil, press?.mailSelection == nil {
            var failed = FailedTurn(text: text, attachments: attachments, visualFrame: visualFrame)
            failed.restoredDraftRevision = restoreDraftIfUntouched(PendingDispatchedSubmission(
                sessionID: sessionID,
                text: text,
                attachments: attachments,
                visualFrame: visualFrame,
                draftRevision: draftRevision,
                priorServerMessageIDs: [],
                press: press
            ))
            failed.press = press
            failed.sessionID = sessionID
            failedTurn = failed
            return failed.restoredDraftRevision == nil ? .keptApart : .backInComposer
        }
        // A request that carried a live frame or asks about an email stays a whole request of its own, so neither is
        // ever dropped.
        let placement: ChatFailedRequestPlacement
        if visualFrame != nil || press?.mailSelection != nil {
            placement = .keptApart
        } else {
            placement = ChatSteeringContinuationPolicy.failedFollowUpPlacement(
                composerText: composerDraft.value.text, hasPendingAttachments: !pendingAttachments.isEmpty
            )
        }
        switch placement {
        case .backInComposer:
            composerDraft.value.replace(with: text)
            pendingAttachments = attachments
            claimComposer(for: press)
        case .keptApart:
            keepRequest(PendingDispatchedSubmission(
                sessionID: sessionID, text: text, attachments: attachments, visualFrame: visualFrame,
                draftRevision: nil, priorServerMessageIDs: [], press: press
            ))
        }
        return placement
    }

    /// A follow-up the server could not take, said in words that match where it went.
    private func followUpUnavailableCopy(_ placement: ChatFailedRequestPlacement) -> String {
        chatCopy(placement == .backInComposer ? .followUpUnavailable : .followUpUnavailableApart)
    }

    /// The reason a follow-up failed. A follow-up that waits apart also says the owner's draft was not touched.
    private func failureNotice(_ error: any Error, placement: ChatFailedRequestPlacement) -> String {
        placement == .backInComposer
            ? message(for: error) : followUpUnavailableCopy(placement) + " " + message(for: error)
    }

    /// What a Steer needs to be checked against the stored history if its answer never arrives: the text, the reply it
    /// went into, and the messages that were already there before it was posted.
    private struct PostedSteer {
        let sessionID: String
        let turnMessageID: String
        let text: String
        let priorMessageIDs: Set<String>
    }

    /// A Steer whose answer never arrived may still have been stored: the server stores the message first. Only the
    /// stored history can say. A stored message that carries this press's id for this conversation and turn proves it was
    /// stored, and only that (see `settleSubmissionReceived`); the words alone never do. A message with exactly this
    /// text, newer than the reply it steered and not there before the post, and no id of this press, is therefore never
    /// taken as proof that this Steer got through: the same words may come from another device or a deliberate repeat,
    /// and an older server names no press at all. History that reaches back past the reply and holds none means nothing
    /// was stored. Unproven, the text goes back to the owner whole and apart from any newer draft, with a notice that says
    /// what is known, and is never sent again by itself: only the owner's explicit Send or Retry does that.
    private func settleUnconfirmedSteer(
        _ posted: PostedSteer,
        error: any Error,
        request: PendingDispatchedSubmission,
        submission: JarvisSharedChatDraft.Submission?,
        acceptedRevision: Int?,
        intent: ChatSteeringContinuationPolicy.FollowUpIntent
    ) async {
        let page = await historyPageForDraftRefusal()
        guard isSessionValid, !Task.isCancelled else { return }
        if let page, let receipt = request.press?.proof(in: page) {
            await settleSubmissionReceived(
                receipt, request: request, submission: submission, acceptedRevision: acceptedRevision,
                registrationID: nil, steering: intent
            )
            return
        }
        let outcome = ChatSteerEvidencePolicy.outcome(
            history: page,
            sessionID: posted.sessionID,
            text: posted.text,
            runningTurnMessageID: posted.turnMessageID,
            priorMessageIDs: posted.priorMessageIDs
        )
        let reason: String
        if let key = outcome.copyKey(placement: .keptApart) {
            reason = chatCopy(key)
        } else {
            reason = failureNotice(error, placement: .keptApart)
        }
        // The Steer was posted and its answer is lost, so nothing proves it was not stored, even when the history shows
        // nothing yet. It is kept apart, whole, and never returns as an ordinary draft or goes out by itself.
        keepRequest(PendingDispatchedSubmission(
            sessionID: request.sessionID, text: request.text, attachments: request.attachments,
            uploadedAttachmentIDs: request.uploadedAttachmentIDs, visualFrame: request.visualFrame,
            draftRevision: nil, priorServerMessageIDs: [], failureMessage: reason, press: request.press
        ))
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
        // Keep unresolved pending-submission recovery intact when the user dismisses an offline/unconfirmed banner
        // so the next foreground or reconnect pass still reconciles the dispatched turn without losing state.
        if actionError == nil {
            failedTurn = nil
        }
    }

    /// The handoff a Voice call left for this Chat, if this Chat belongs to the signed-in session that call ran in.
    /// A Chat of an older or invalidated session takes nothing and leaves it where it is.
    func takeVoiceTypedHandoff(from voice: VoiceScreenModel?) -> VoiceTypedHandoff? {
        guard isSessionValid else { return nil }
        return voice?.takeTypedHandoff(epoch: sessionEpoch)
    }

    /// Takes what a Voice call left behind. Each typed message whose outcome is unknown is kept apart as a request of
    /// its own (never sent, never added to the composer or the shared draft that Windows shows as unsent text, and the
    /// owner decides it once the conversation has been checked), together with who it went out as and the Chat the call
    /// was launched from, so the owner's records can name exactly that press. A press that carries an identity is never
    /// folded into the draft and never dropped without a word: one that cannot be kept (the signed-in session moved
    /// on) is said aloud in the notice. Only a press with no identity (nothing can name it) falls back to ordinary
    /// text if it cannot be kept. The words the owner typed after those join the saved draft after whatever is already
    /// there (waiting for the shared draft's restore, so a saved or remote draft is never replaced), and the notice says
    /// to check the conversation. The kept presses are then checked once, with no timer behind it.
    func adoptVoiceTypedHandoff(_ handoff: VoiceTypedHandoff, notice: String?) {
        let placement = handoff.placement { keepVoicePressApart($0) != nil }
        let ordinary = placement.ordinaryText
        if !ordinary.isEmpty {
            holdBackHomeFollowUp()
            if let sharedDraft {
                sharedDraft.adopt(ordinary)
            } else if let words = VoiceTypedHandoff(draft: ordinary, notice: nil) {
                composerDraft.value = words.merged(into: composerDraft.value)
            }
        }
        let lead = [notice, placement.unkept.isEmpty ? nil : chatCopy(.keptVoiceNotKept)]
            .compactMap { $0 }.joined(separator: " ")
        if !lead.isEmpty {
            turnNotice = lead
            adoptedVoiceNotice = lead
        }
        checkKeptVoicePresses()
    }

    /// Looks at each kept Voice press in the owner's own records and applies only what they prove, by the kept request's
    /// own id. The exact lookup comes first, by the press's id in the Voice conversation it was made in, and finds it
    /// however far back it is. Where the lookup cannot answer (an older server, an unavailable lookup, an unreadable
    /// reply), a bounded read of that conversation's History may still name it, but finding nothing there proves
    /// nothing. A press that is not proven stays whole and unchanged, and nothing here ever sends: only an explicit
    /// check tells the owner that the look could not settle it.
    private func checkKeptVoicePresses(explicit: Bool = false) {
        guard isSessionValid, let client else { return }
        let epoch = sessionEpoch
        let candidates = keptRequests.compactMap { kept -> (id: UUID, held: VoiceHeldPress)? in
            guard let held = kept.payload.voicePress, !kept.payload.voiceNeverHandedToModel else { return nil }
            return (kept.id, held)
        }
        guard !candidates.isEmpty else { return }
        voicePressCheck?.cancel()
        voiceCheckGeneration += 1
        let generation = voiceCheckGeneration
        isCheckingKeptVoicePress = true
        voicePressCheck = Task { [weak self] in
            guard let self else { return }
            let outcomes = await VoicePressCheck.outcomes(
                for: candidates.map(\.held), epoch: epoch,
                lookup: { try await client.submission($0) },
                readPage: { [weak self] sessionID, before in
                    await self?.fetchSessionHistoryPageForReconciliation(sessionID: sessionID, before: before)
                },
                readMessage: { sessionID, id in try? await client.storedMessage(id: id, sessionId: sessionID) }
            )
            guard self.voiceCheckGeneration == generation else { return }
            self.isCheckingKeptVoicePress = false
            self.voicePressCheck = nil
            guard !Task.isCancelled, self.isSessionValid, self.sessionEpoch == epoch else { return }
            for candidate in candidates {
                self.applyVoiceOutcome(
                    outcomes[candidate.held.clientMessageID] ?? .unknown, toKept: candidate.id, explicit: explicit
                )
            }
        }
    }

    /// What one proven outcome does to the kept Voice press it names. Stored says the words are in the conversation the
    /// press was made in, so the kept copy is released without sending anything; a stored reply linked to it only says
    /// where a stored message is, never that the request was carried out or played. The server's own mark "never handed
    /// to the model" keeps the request whole and says so, for that press alone. Nothing else is read as an answer, a
    /// failure or a send, and an outcome nothing proved only changes what the notice says when the owner asked.
    private func applyVoiceOutcome(_ outcome: VoicePressOutcome, toKept id: UUID, explicit: Bool) {
        guard let kept = keptRequests.first(where: { $0.id == id }), let held = kept.payload.voicePress else { return }
        switch outcome {
        case .neverHandedToModel(let receipt):
            guard held.isProven(by: receipt, epoch: sessionEpoch), !kept.payload.voiceNeverHandedToModel else { return }
            let message = chatCopy(.keptVoiceNeverHandedOff)
            updateKeptRequest(id: id) {
                $0.voiceNeverHandedToModel = true
                $0.failureMessage = message
            }
        case .stored(let receipt, let answerMessageID):
            // A request already marked never handed to the model stays whole when a later read no longer carries the
            // mark (for example conflicting rows): the mark came from the server and only the owner decides what
            // happens to it.
            guard held.isProven(by: receipt, epoch: sessionEpoch), !kept.payload.voiceNeverHandedToModel else { return }
            releaseKeptRequest(id: id)
            if actionError == nil, explicit || turnNotice == nil || turnNotice == adoptedVoiceNotice {
                turnNotice = chatCopy(answerMessageID == nil ? .keptVoiceAlreadyStored : .keptVoiceStoredAnswered)
            }
        case .unknown:
            guard explicit, !kept.payload.voiceNeverHandedToModel else { return }
            let message = chatCopy(.keptVoiceUnknown)
            updateKeptRequest(id: id) { $0.failureMessage = message }
        }
    }

    /// A History page the screen already holds named this press by its own identity. The same rules as any other
    /// outcome, and a page cannot say the press is absent.
    private func applyVoiceReceipt(_ receipt: VoicePressReceipt, toKept id: UUID) {
        applyVoiceOutcome(
            receipt.dispatch == .undispatched ? .neverHandedToModel(receipt) : .stored(receipt, answerMessageID: nil),
            toKept: id, explicit: false
        )
    }

    func dismissActionError() {
        actionError = nil
        failedTurn = nil
        turnRecovery?.clearUndispatchedRetry(epoch: sessionEpoch)
    }

    /// The initial workspace-ready and every reconnect already request Now and jobs. Let that
    /// first event own the read, without holding up Chat or losing Now when the stream is slow.
    private func refreshOnActivityConnection() async {
        guard !fixtureMode, updatesClient != nil else { await refreshActivity(); return }
        initialActivityRead?.cancel()
        let previous = activityRefreshID
        initialActivityRead = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(1)) } catch { return }
            guard let self, !Task.isCancelled, self.activityRefreshID == previous else { return }
            await self.refreshActivity()
        }
    }

    func refreshActivity() async {
        guard isSessionValid, !lifecycle.isObservationSuspended else { return }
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
        guard !Task.isCancelled, isSessionValid, !lifecycle.isObservationSuspended, activityRefreshID == requestID else { return }
        activityError = errors.0 ?? errors.1
        await JarvisFactoryLiveActivityController.synchronize(
            nowFeed?.running ?? [], backgroundTasks: backgroundTasks,
            factoryClient: factoryClient, language: appLanguage
        )
        guard !Task.isCancelled, isSessionValid, !lifecycle.isObservationSuspended, activityRefreshID == requestID else { return }
        await JarvisApprovalNotificationCoordinator.shared.synchronize(
            nowFeed?.confirmations ?? [], language: appLanguage, questions: nowFeed.map { $0.questions ?? [] }
        )
        guard !Task.isCancelled, isSessionValid, !lifecycle.isObservationSuspended, activityRefreshID == requestID else { return }
        consumeLockScreenApprovalResult()
    }

    private func refreshNowFeed(_ client: JarvisNowFeedClient, requestID: UUID) async -> String? {
        do {
            let feed = try await client.load()
            guard !Task.isCancelled, isSessionValid, !lifecycle.isObservationSuspended, activityRefreshID == requestID else { return nil }
            replaceNowFeed(feed)
            return nil
        } catch {
            guard !Task.isCancelled, isSessionValid, !lifecycle.isObservationSuspended, activityRefreshID == requestID else { return nil }
            activityError = message(for: error)
            return activityError
        }
    }

    private func refreshBackgroundTasks(_ client: JarvisNowFeedClient, requestID: UUID) async -> String? {
        do {
            let tasks = try await client.backgroundTasks()
            guard !Task.isCancelled, isSessionValid, !lifecycle.isObservationSuspended, activityRefreshID == requestID else { return nil }
            backgroundTasks = tasks
            return nil
        } catch {
            guard !Task.isCancelled, isSessionValid, !lifecycle.isObservationSuspended, activityRefreshID == requestID else { return nil }
            activityError = message(for: error)
            return activityError
        }
    }

    func resumeIfSuspended() async {
        guard isSessionValid, didLoad else { return }
        adoptSharedTurnRecovery()
        syncSharedSubmissionState()
        guard lifecycle.isObservationSuspended
            || lifecycle.needsRecoveryOnResume
            || needsPostLoadResumeRecovery
            || !isReadyForHandoff
            || hasActiveSharedPreAckSubmission
            || sendTask?.isCancelled == true else {
            return
        }
        await resume()
    }

    func resume() async {
        guard isSessionValid, !Task.isCancelled else { return }
        guard !fixtureMode || JarvisChatFeedbackFixtureTransport.isEnabled else {
            // Fixtures read nothing again; the kept conversation is simply shown.
            lifecycle.resumeObservation()
            if didLoad { isReadyForHandoff = true }
            return
        }
        let previous = resumeTask
        previous?.cancel()
        if let previous {
            await previous.value
            guard !Task.isCancelled, isSessionValid else { return }
        }
        lifecycle.resumeObservation()
        let task = Task { [weak self] in
            guard let self else { return }
            await self.performResume()
        }
        resumeTask = task
        await withTaskCancellationHandler {
            await task.value
        } onCancel: {
            task.cancel()
        }
    }

    private func performResume() async {
        let outcome = await ChatResumeCoordinator.run(
            isSessionValid: { self.isSessionValid },
            isObservationSuspended: { self.lifecycle.isObservationSuspended },
            isSending: { self.lifecycle.isSending },
            cancelledObservationTask: {
                guard let task = self.sendTask, task.isCancelled else { return nil }
                return task
            },
            unwindingObservationTask: {
                guard let task = self.sendTask, !self.lifecycle.isSending else { return nil }
                return task
            },
            waitForSharedPreAckHandoff: {
                await self.waitForSharedPreAckHandoffIfNeeded()
            },
            adoptRecovery: {
                self.adoptSharedTurnRecovery()
                self.syncSharedSubmissionState()
            },
            hasPendingDispatchedSubmission: {
                self.hasPendingDispatchedSubmission
            },
            resolvePendingDispatchedSubmission: {
                await self.resolvePendingDispatchedSubmissionIfNeeded()
            },
            reattachActiveTurn: {
                await self.reattachActiveTurnIfNeeded()
            },
            refreshHistory: { liveUpdate in
                _ = await self.refreshHistory(liveUpdate ? .liveUpdate : .normal)
            },
            markReadyForHandoffIfEligible: {
                if self.isSessionValid
                    && !Task.isCancelled
                    && !self.lifecycle.isObservationSuspended
                    && self.didLoad
                    && !self.isReadyForHandoff
                    && !self.hasActiveSharedPreAckSubmission {
                    self.isReadyForHandoff = true
                }
            },
            refreshActivity: {
                await self.refreshOnActivityConnection()
            }
        )
        if outcome != .aborted,
           isSessionValid,
           !Task.isCancelled,
           !lifecycle.isObservationSuspended,
           !hasActiveSharedPreAckSubmission,
           isReadyForHandoff {
            needsPostLoadResumeRecovery = false
        }
        sendArmedHomeFollowUpIfIdle()
        sendWaitingRequestIfIdle()
    }

    /// Chat left the screen but keeps the conversation. Nothing is read or sent until it is shown again, and words
    /// handed to it meanwhile wait until the return has checked the server.
    func leaveScreen() {
        // An unacknowledged send is still followed, so Chat stays as if it had never been left.
        let awaitsAcknowledgement = lifecycle.isSending && lifecycle.activeTurn == nil
        suspendObservation()
        if !awaitsAcknowledgement { isReadyForHandoff = false }
        replyFocusRequest = nil
        endPlusChoice()
    }

    func suspendObservation() {
        initialActivityRead?.cancel()
        initialActivityRead = nil
        resumeTask?.cancel()
        resumeTask = nil
        switch lifecycle.suspendObservation() {
        case .none:
            break
        case .cancelLocalObservation(let turn):
            turnRecovery?.remember(turn, epoch: sessionEpoch)
            sendTask?.cancel()
        case .waitForServerAcknowledgement:
            // Leave the original submission alone briefly until the server acknowledges it with `event: user`;
            // once `event: user` arrives, `consume` immediately ends the handoff task and detaches local observation.
            break
        }
    }

    private func handleTurnRecoveryStateChange() {
        if let turnRecovery, !turnRecovery.isCurrent(epoch: sessionEpoch) {
            handleSessionInvalidation()
            return
        }
        if !lifecycle.isObservationSuspended {
            adoptSharedTurnRecovery()
        }
        syncSharedSubmissionState()
        refreshKeptRequests()
        sendArmedHomeFollowUpIfIdle()
        sendWaitingRequestIfIdle()
    }

    private func handleSessionInvalidation(authFailure: Bool = false) {
        if authFailure {
            steeringQueue.recordAuthInvalidation()
        } else {
            steeringQueue.invalidate()
        }
        guard !isSessionInvalidated else { return }
        isSessionInvalidated = true
        needsPostLoadResumeRecovery = false
        replyTarget = nil
        retryReplyTarget = nil
        preparedHistory?.task.cancel()
        preparedHistory = nil
        turnAcceptance?.finish()
        turnAcceptance = nil
        acceptedTurnID?.cancel()
        acceptedTurnID = nil
        resumeTask?.cancel()
        resumeTask = nil
        sendTask?.cancel()
        sendTask = nil
        olderLoadTask?.cancel()
        olderLoadTask = nil
        historyCoordinator.invalidate()
        initialActivityRead?.cancel()
        initialActivityRead = nil
        activityRefreshID = UUID()
        stopLiveStream()
        endSendHandoffBackgroundTask()
        endStopBackgroundTask()
        sessionLookup?.cancel()
        sessionLookup = nil
        sessionID = nil
        optimisticMessageID = nil
        adoptedUndispatchedRetryID = nil
        pendingDispatchedSubmission = nil
        inFlightDispatchedSubmission = nil
        inFlightUndispatchedSubmission = nil
        activePreAckSubmissionID = nil
        failedTurn = nil
        localKeptRequests.removeAll()
        keptRequests = []
        handoffClaim = nil
        plusChoice = nil
        homeFollowUp = nil
        homeQuotes = [:]
        actionError = nil
        turnNotice = nil
        unconfirmedTurnID = nil
        isAwaitingSharedSubmission = false
        isReadyForHandoff = false
        isLoading = false
        isLoadingOlder = false
        lifecycle.resetForNewSession()
        replyDetail.reset()
        syncLifecyclePublishedState()
        if authFailure, let turnRecovery, turnRecovery.isCurrent(epoch: sessionEpoch) {
            turnRecovery.invalidate()
        }
    }

    private func adoptSharedTurnRecovery() {
        guard isSessionValid, let turnRecovery, turnRecovery.isCurrent(epoch: sessionEpoch) else { return }
        if pendingDispatchedSubmission == nil,
           let sharedPending = turnRecovery.pendingSubmission(epoch: sessionEpoch) {
            pendingDispatchedSubmission = sharedPending
        }
        lifecycle.adoptSharedRecovery(
            rememberedTurn: turnRecovery.rememberedTurn(epoch: sessionEpoch),
            pendingSubmissionRecovery: turnRecovery.hasPendingSubmissionRecovery(epoch: sessionEpoch),
            pendingSubmissionSessionID: turnRecovery.pendingSubmissionSessionID(epoch: sessionEpoch)
        )
        if failedTurn == nil,
           !lifecycle.isSending,
           !hasPendingDispatchedSubmission,
           let undispatched = turnRecovery.undispatchedRetry(epoch: sessionEpoch) {
            let retrySubmissionID = turnRecovery.undispatchedRetrySubmissionID(epoch: sessionEpoch)
            guard retrySubmissionID == nil || adoptedUndispatchedRetryID != retrySubmissionID else { return }
            adoptedUndispatchedRetryID = retrySubmissionID
            var retry = FailedTurn(
                text: undispatched.text,
                attachments: undispatched.attachments,
                visualFrame: undispatched.visualFrame
            )
            retry.restoredDraftRevision = restoreDraftIfUntouched(undispatched)
            retry.press = undispatched.press
            retry.sessionID = undispatched.sessionID
            if let refusal = retry.press?.homeFollowUp?.refusal, retry.restoredDraftRevision != nil {
                // The words and their Home message are back in the box together, as on screen.
                turnRecovery.clearUndispatchedRetry(epoch: sessionEpoch)
                actionError = message(for: JarvisChatClientError.homeFollowUpRefused(refusal))
                return
            }
            failedTurn = retry
            if actionError == nil {
                actionError = undispatched.failureMessage ?? Self.preDispatchCancellationMessage
            }
        }
    }

    private static func homeRetryNotice(_ refusal: ChatHomeFollowUpRefusal) -> JarvisChatLocalizationKey {
        switch refusal {
        case .stale: .homeFollowUpStaleRetry
        case .unavailable: .homeFollowUpUnavailableRetry
        case .unsupported: .homeFollowUpUnsupportedRetry
        }
    }

    private func syncSharedSubmissionState() {
        let awaiting = !lifecycle.isSending && (turnRecovery?.hasActivePreAckSubmission(epoch: sessionEpoch) ?? false)
        if isAwaitingSharedSubmission != awaiting {
            isAwaitingSharedSubmission = awaiting
        }
        if awaiting && statusLine == nil {
            statusLine = JarvisChatLocalization.string(.thinkingReconnecting, language: appLanguage)
        } else if !awaiting && !lifecycle.isSending &&
                    statusLine == JarvisChatLocalization.string(.thinkingReconnecting, language: appLanguage) {
            statusLine = nil
        }
    }

    private func waitForSharedPreAckHandoffIfNeeded() async {
        guard isSessionValid else { return }
        syncSharedSubmissionState()
        guard isSessionValid, isAwaitingSharedSubmission else { return }
        await turnRecovery?.waitForPreAckHandoff(epoch: sessionEpoch)
        guard isSessionValid else { return }
        syncSharedSubmissionState()
    }

    private func finishActivePreAckSubmission(id: UUID) {
        if activePreAckSubmissionID == id {
            activePreAckSubmissionID = nil
        }
        turnRecovery?.finishPreAckSubmission(id: id, epoch: sessionEpoch)
    }

    private func clearPendingSubmissionRecovery() {
        pendingDispatchedSubmission = nil
        lifecycle.clearPendingSubmissionRecovery()
        turnRecovery?.clearPendingSubmission(epoch: sessionEpoch)
    }

    private func syncLifecyclePublishedState() {
        let sending = lifecycle.isSending
        if isSending != sending { isSending = sending }
        let cancelAvailable = lifecycle.activeMessageID != nil
        if canCancel != cancelAvailable { canCancel = cancelAvailable }
        syncSharedSubmissionState()
        if !sending {
            sendArmedHomeFollowUpIfIdle()
            sendWaitingRequestIfIdle()
        }
    }

    private func beginSendHandoffBackgroundTask() {
        endSendHandoffBackgroundTask()
        guard turnRecovery?.isCurrent(epoch: sessionEpoch) ?? true else { return }
        let lease = JarvisBackgroundTaskLease()
        sendHandoffLease = lease
        let taskID = UIApplication.shared.beginBackgroundTask(withName: "jarvis.chat.send.handoff") { [weak self, lease] in
            // End this exact background task synchronously before returning, even if the model has been released.
            let didEnd = lease.end(synchronous: true)
            guard didEnd else { return }
            if Thread.isMainThread {
                MainActor.assumeIsolated {
                    self?.handleSendHandoffExpiration(for: lease)
                }
            } else {
                DispatchQueue.main.async {
                    MainActor.assumeIsolated {
                        self?.handleSendHandoffExpiration(for: lease)
                    }
                }
            }
        }
        lease.install(taskID)
        if let turnRecovery {
            if let leaseID = turnRecovery.registerBackgroundLease(lease, epoch: sessionEpoch) {
                sendHandoffLeaseID = leaseID
            } else {
                sendHandoffLease = nil
                sendHandoffLeaseID = nil
            }
        }
    }

    private func endSendHandoffBackgroundTask() {
        let lease = sendHandoffLease
        let leaseID = sendHandoffLeaseID
        sendHandoffLease = nil
        sendHandoffLeaseID = nil
        if let leaseID {
            turnRecovery?.unregisterBackgroundLease(id: leaseID)
        }
        _ = lease?.end(synchronous: true)
    }

    private func handleSendHandoffExpiration(for lease: JarvisBackgroundTaskLease) {
        guard sendHandoffLease === lease else { return }
        let leaseID = sendHandoffLeaseID
        sendHandoffLease = nil
        sendHandoffLeaseID = nil
        if let leaseID {
            turnRecovery?.unregisterBackgroundLease(id: leaseID)
        }
        if lifecycle.isSending && lifecycle.activeTurn == nil {
            _ = lifecycle.suspendObservation()
            let submissionID = activePreAckSubmissionID
            activePreAckSubmissionID = nil
            if isSessionValid, let submissionID {
                if let dispatched = inFlightDispatchedSubmission {
                    let published = turnRecovery?.publishPendingSubmission(
                        sessionID: dispatched.sessionID,
                        payload: dispatched,
                        submissionID: submissionID,
                        epoch: sessionEpoch
                    ) ?? true
                    if published {
                        pendingDispatchedSubmission = dispatched
                    }
                } else if let undispatched = inFlightUndispatchedSubmission {
                    let retryPayload = PendingDispatchedSubmission(
                        sessionID: undispatched.sessionID,
                        text: undispatched.text,
                        attachments: undispatched.attachments,
                        visualFrame: undispatched.visualFrame,
                        draftRevision: undispatched.draftRevision,
                        priorServerMessageIDs: [],
                        failureMessage: Self.preDispatchCancellationMessage,
                        press: undispatched.press
                    )
                    _ = turnRecovery?.publishUndispatchedRetry(
                        retryPayload,
                        submissionID: submissionID,
                        epoch: sessionEpoch
                    )
                } else {
                    _ = turnRecovery?.finishPreAckSubmission(id: submissionID, epoch: sessionEpoch)
                }
            }
            sendTask?.cancel()
        }
    }

    private func beginStopBackgroundTask() {
        endStopBackgroundTask()
        guard turnRecovery?.isCurrent(epoch: sessionEpoch) ?? true else { return }
        let lease = JarvisBackgroundTaskLease()
        stopBackgroundLease = lease
        let taskID = UIApplication.shared.beginBackgroundTask(withName: "jarvis.chat.stop") { [weak self, lease] in
            let didEnd = lease.end(synchronous: true)
            guard didEnd else { return }
            if Thread.isMainThread {
                MainActor.assumeIsolated {
                    guard let self, self.stopBackgroundLease === lease else { return }
                    let leaseID = self.stopBackgroundLeaseID
                    self.stopBackgroundLease = nil
                    self.stopBackgroundLeaseID = nil
                    if let leaseID { self.turnRecovery?.unregisterBackgroundLease(id: leaseID) }
                }
            } else {
                DispatchQueue.main.async {
                    MainActor.assumeIsolated {
                        guard let self, self.stopBackgroundLease === lease else { return }
                        let leaseID = self.stopBackgroundLeaseID
                        self.stopBackgroundLease = nil
                        self.stopBackgroundLeaseID = nil
                        if let leaseID { self.turnRecovery?.unregisterBackgroundLease(id: leaseID) }
                    }
                }
            }
        }
        lease.install(taskID)
        if let turnRecovery {
            if let leaseID = turnRecovery.registerBackgroundLease(lease, epoch: sessionEpoch) {
                stopBackgroundLeaseID = leaseID
            } else {
                stopBackgroundLease = nil
                stopBackgroundLeaseID = nil
            }
        }
    }

    private func endStopBackgroundTask() {
        let lease = stopBackgroundLease
        let leaseID = stopBackgroundLeaseID
        stopBackgroundLease = nil
        stopBackgroundLeaseID = nil
        if let leaseID {
            turnRecovery?.unregisterBackgroundLease(id: leaseID)
        }
        _ = lease?.end(synchronous: true)
    }

    func watchActivity() async {
        guard isSessionValid, !lifecycle.isObservationSuspended else { return }
        guard !fixtureMode || JarvisChatFeedbackFixtureTransport.isEnabled else { return }
        guard let updatesClient else { return }
        let (refreshes, refresh) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        async let reload: Void = watchLiveRefreshes(refreshes)
        do {
            for try await event in updatesClient.events() {
                try Task.checkCancellation()
                guard isSessionValid, !lifecycle.isObservationSuspended else { break }
                switch event {
                case .chatToolActivity(let tool):
                    observePersonalMemoryWrite(tool)
                    receipts?.observe(tool)
                    if tool.source == "chat", !isSending, tool.outcome == nil,
                       let sessionID, !hasPendingDispatchedSubmission, !hasActiveSharedPreAckSubmission {
                        // A Windows question may start after Chat opened. Reattach through the existing
                        // session-scoped, read-only replay. A feed event alone cannot select a turn.
                        _ = await reattachActiveTurnIfNeeded(preferredSessionID: sessionID)
                    }
                    guard tool.source == "voice" || (isSending && turnMessageIDs.contains(tool.messageId)) else { continue }
                    recordToolActivity(tool)
                case .pendingConfirmationsChanged, .activityChanged, .factoryBoardChanged:
                    refresh.yield(())
                case .workspaceReady:
                    initialActivityRead?.cancel()
                    initialActivityRead = nil
                    refresh.yield(())
                    guard isSessionValid, !lifecycle.isObservationSuspended else { break }
                    if !hasActiveSharedPreAckSubmission {
                        if hasPendingDispatchedSubmission {
                            await resolvePendingDispatchedSubmissionIfNeeded()
                        } else {
                            _ = await reattachActiveTurnIfNeeded()
                        }
                    }
                case .connectionInterrupted:
                    discardOpenVoiceActivity()
                case .settingsChanged, .workspaceCommand, .workspaceCancel, .unknown:
                    break
                }
            }
        } catch is CancellationError {
        } catch {
            if !Task.isCancelled && isSessionValid && !lifecycle.isObservationSuspended && nowFeed == nil {
                activityError = message(for: error)
            }
        }
        discardOpenVoiceActivity()
        refresh.finish()
        await reload
    }

    private func watchLiveRefreshes(_ refreshes: AsyncStream<Void>) async {
        for await _ in refreshes {
            guard !Task.isCancelled, isSessionValid, !lifecycle.isObservationSuspended else { return }
            // One read per batch; keep a trailing invalidation if anything changed during it.
            async let history = refreshHistory(.liveUpdate)
            await refreshActivity()
            _ = await history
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

    func respond(_ action: JarvisNotificationAction) async {
        guard !fixtureMode, let nowClient, isSessionValid, !JarvisComposition.accountAccessSuspended else { return }
        let id: String
        switch action {
        case .change(let proposal, _):
            guard resolvingConfirmationDecisions[proposal] == nil,
                  nowFeed?.confirmations.contains(where: { $0.id == proposal && $0.canChange == true }) == true else { return }
            id = proposal
        case .answer(let question, _, _): id = question.rawValue
        case .undo: return
        }
        guard answeringNotifications.insert(id).inserted else { return }
        defer { answeringNotifications.remove(id) }
        activityMessage = nil
        do {
            let result = try await nowClient.respond(to: action) { [weak self] in
                guard await self?.hasValidSession == true else { throw CancellationError() }
            }
            guard isSessionValid, !Task.isCancelled else { return }
            activityMessage = result.message
            if result == .correctionSent {
                locallyResolvedConfirmationIDs.insert(id)
                await JarvisApprovalNotificationCoordinator.shared.dismissNotification(confirmationID: id)
            }
        } catch {
            guard isSessionValid, !Task.isCancelled else { return }
            activityMessage = JarvisNotificationResult.unverified.message
        }
        await JarvisAppCache.invalidate(.notifications)
        await refreshActivity()
        // Both answers and corrections are saved on the original turn. Reconcile without replacing the draft.
        _ = await refreshHistory(.liveUpdate)
    }

    func resolve(_ confirmation: PendingConfirmation, decision: ConfirmationDecision) async {
        guard !fixtureMode, let nowClient,
              !isResolving(confirmation) else { return }
        resolvingConfirmationDecisions[confirmation.id] = decision
        activityMessage = nil
        defer { resolvingConfirmationDecisions.removeValue(forKey: confirmation.id) }
        do {
            try await nowClient.resolveConfirmation(id: confirmation.id, decision: decision)
            if decision == .approve {
                NotificationCenter.default.post(
                    name: .jarvisChangeApproved, object: nil,
                    userInfo: ["id": confirmation.id, "kind": confirmation.actionKind]
                )
            }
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
        resolvingConfirmationDecisions[confirmation.id] != nil || answeringNotifications.contains(confirmation.id)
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
        submissionRegistrationID: UUID,
        text: String,
        attachments: [PendingChatAttachment],
        visualFrame: PendingVisualFrame?,
        draftRevision: UUID?,
        submission: JarvisSharedChatDraft.Submission?,
        queuedAfterRefusal: Bool,
        press: ChatHeldPress?,
        targetSessionID: String?
    ) async {
        var held = press ?? ChatHeldPress.begin()
        // A retried request goes to the conversation it was made for, wherever the screen is now.
        let intendedSessionID = targetSessionID ?? sessionID
        inFlightUndispatchedSubmission = PendingDispatchedSubmission(
            sessionID: intendedSessionID,
            text: text,
            attachments: attachments,
            visualFrame: visualFrame,
            draftRevision: draftRevision,
            priorServerMessageIDs: [],
            press: held
        )
        defer {
            inFlightDispatchedSubmission = nil
            inFlightUndispatchedSubmission = nil
            endSendHandoffBackgroundTask()
            finishActivePreAckSubmission(id: submissionRegistrationID)
            sharedDraft?.finish(submission, acceptedRevision: nil)
            sentTurnAttachments = []
            finishObservingTurn(token: token)
            restoreReplyDetail()
        }
        var retry = FailedTurn(
            text: text, attachments: attachments, visualFrame: visualFrame, press: held, sessionID: intendedSessionID
        )
        guard let client else {
            discardOptimisticMessage()
            await handleSubmissionFailure(
                JarvisClientError.serviceUnavailable,
                token: token,
                submissionRegistrationID: submissionRegistrationID,
                retry: retry,
                draftRevision: draftRevision,
                queuedAfterRefusal: queuedAfterRefusal
            )
            actionError = startupError ?? "Chat is unavailable."
            return
        }

        var priorServerMessageIDs = Set(
            messages.filter { $0.sessionID != "local" && (intendedSessionID == nil || $0.sessionID == intendedSessionID) }.map(\.id)
        )
        var attachmentIDs: [String] = []
        var revision: Int?
        do {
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
            if (targetSessionID ?? self.sessionID) == nil {
                statusLine = thinkingPhrase
                _ = try await conversationSessionID(client)
            }
            statusLine = thinkingPhrase
            guard let sessionID = targetSessionID ?? self.sessionID else { throw JarvisClientError.invalidRequest }
            retry.sessionID = sessionID
            var visualContext: ChatVisualContext?
            if let visualFrame {
                visualContext = try await client.uploadVisualFrame(
                    sessionId: sessionID, source: visualFrame.source, jpeg: visualFrame.jpeg, question: text
                )
            }
            let sentRevision = await sharedDraft?.revision(for: submission)
            revision = sentRevision
            try Task.checkCancellation()
            guard isSessionValid else { throw CancellationError() }
            priorServerMessageIDs = Set(messages.filter { $0.sessionID == sessionID && $0.sessionID != "local" }.map(\.id))
            inFlightUndispatchedSubmission = nil
            // From here the server may store the message without the phone ever hearing back.
            held = held.posted(.init(kind: .turn, sessionID: sessionID))
            retry.press = held
            inFlightDispatchedSubmission = PendingDispatchedSubmission(
                sessionID: sessionID,
                text: text,
                attachments: attachments,
                uploadedAttachmentIDs: attachmentIDs,
                visualFrame: visualFrame,
                draftRevision: draftRevision,
                priorServerMessageIDs: priorServerMessageIDs,
                press: held
            )
            lifecycle.markSubmissionDispatched(sessionID: sessionID, token: token)
            let events = try await client.sendTurn(
                sessionId: sessionID,
                text: text,
                attachmentIds: attachmentIDs,
                visualContext: visualContext,
                draftRevision: sentRevision,
                submissionId: held.id,
                homeBriefingRef: held.homeFollowUp?.ref,
                mailSelection: held.mailSelection
            )
            try await consume(
                events,
                token: token,
                submissionRegistrationID: submissionRegistrationID,
                submittedAttachments: attachments
            ) {
                self.sharedDraft?.finish(submission, acceptedRevision: sentRevision)
            }
            discardOptimisticMessage()
            finishObservingTurn(token: token)
            guard isSessionValid else { return }
            // The reply is already on screen from the stream, so a history refresh that fails now is not the turn failing.
            _ = await refreshHistory(.afterTurn)
        } catch {
            discardOptimisticMessage()
            await handleSubmissionFailure(
                error,
                token: token,
                submissionRegistrationID: submissionRegistrationID,
                retry: retry,
                draftRevision: draftRevision,
                uploadedAttachmentIDs: attachmentIDs,
                priorServerMessageIDs: priorServerMessageIDs,
                queuedAfterRefusal: queuedAfterRefusal,
                submissionID: submission?.id,
                submission: submission,
                sentRevision: revision
            )
        }
    }

    private func discardOptimisticMessage() {
        guard let id = optimisticMessageID else { return }
        optimisticMessageID = nil
        removeMessages(ids: [id])
    }

    /// The conversation a send or a share goes into: the one this screen holds, else the existing one, else a new
    /// one. Callers that arrive together share the search, so only one conversation is ever started.
    private func conversationSessionID(_ client: JarvisChatClient) async throws -> String {
        if let sessionID { return sessionID }
        let lookup = sessionLookup ?? Task {
            if let existing = try await existingSessionID(client) { return existing }
            return try await client.createSession().id
        }
        sessionLookup = lookup
        defer { if sessionLookup == lookup { sessionLookup = nil } }
        let id = try await lookup.value
        guard isSessionValid else { throw CancellationError() }
        if sessionID == nil { sessionID = id }
        return sessionID ?? id
    }

    /// The conversation Dan already has, for a screen that holds none: the one this signed-in session last used, else
    /// the newest History names. Nil only when History was read to its start and holds no Chat message. A failed read
    /// throws, and so does a search that is not finished, so nothing is started on a guess. A long Voice call can fill
    /// many pages: each try reads at most seven and the next goes on from there.
    private func existingSessionID(_ client: JarvisChatClient) async throws -> String? {
        if let known = turnRecovery?.chatSessionID(epoch: sessionEpoch) { return known }
        if hasReadHistory && historyPaging.nextCursor == nil { return nil }
        var page = try await client.history(limit: 100)
        let newest = page.messages.compactMap { Int64($0.id) }.max()
        var reads = 0
        while !page.messages.contains(where: { $0.channel == .chat }), let cursor = page.nextCursor {
            let span = turnRecovery?.voiceOnlyHistory(epoch: sessionEpoch)
            guard reads < 6 else {
                if let newest {
                    turnRecovery?.setVoiceOnlyHistory(.init(newest: newest, cursor: cursor), epoch: sessionEpoch)
                }
                throw ConversationUnidentified()
            }
            page = try await client.history(limit: 100, before: span?.resume(before: cursor) ?? cursor)
            reads += 1
        }
        try Task.checkCancellation()
        guard isSessionValid else { throw CancellationError() }
        return page.messages.last { $0.channel == .chat }?.sessionId
    }

    private func reattach(_ turn: ActiveChatTurn, token: ChatTurnObservationCoordinator.ObservationToken) async {
        defer {
            finishObservingTurn(token: token)
            restoreReplyDetail()
        }
        guard isSessionValid, let client else { return }
        do {
            try await consume(client.reattachTurn(sessionId: turn.sessionId, messageId: turn.messageId), token: token)
            finishObservingTurn(token: token)
            guard isSessionValid else { return }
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
        submissionRegistrationID: UUID,
        retry: FailedTurn,
        draftRevision: UUID?,
        uploadedAttachmentIDs: [String] = [],
        priorServerMessageIDs: Set<String> = [],
        queuedAfterRefusal: Bool = false,
        submissionID: UUID? = nil,
        submission: JarvisSharedChatDraft.Submission? = nil,
        sentRevision: Int? = nil
    ) async {
        if ChatSteeringContinuationPolicy.isAuthInvalidationError(error) {
            finishActivePreAckSubmission(id: submissionRegistrationID)
            handleSessionInvalidation(authFailure: true)
            return
        }
        let action = lifecycle.recordSubmissionFailure(
            error: error,
            taskCancelled: Task.isCancelled,
            token: token
        )
        finishObservingTurn(token: token)
        guard action != .ignore else {
            finishActivePreAckSubmission(id: submissionRegistrationID)
            return
        }
        endSendHandoffBackgroundTask()
        acknowledgment = nil
        progressUpdates = []
        var retry = retry
        let homeRefusal = (error as? JarvisChatClientError)?.homeFollowUpRefusal
        if let homeRefusal, let ref = retry.press?.homeFollowUp?.ref {
            // The question keeps its Home message wherever it is held; only Dan removes or replaces it.
            retry.press = retry.press?.refused(homeRefusal)
            if homeRefusal.blocksResend, homeFollowUp?.ref == ref { homeFollowUp?.refusal = homeRefusal }
            // Home reads again, so Dan can choose the current card. An older server refuses every message.
            if homeRefusal != .unsupported { onHomeFollowUpRefused(ref) }
        }
        switch action {
        case .ignore:
            finishActivePreAckSubmission(id: submissionRegistrationID)
        case .detached:
            streamingText = ""
            if let remembered = lifecycle.rememberedTurn {
                turnRecovery?.remember(remembered, epoch: sessionEpoch)
            }
            finishActivePreAckSubmission(id: submissionRegistrationID)
        case .stopped:
            turnRecovery?.clearRememberedTurn(epoch: sessionEpoch)
            finishActivePreAckSubmission(id: submissionRegistrationID)
            turnNotice = (error as? JarvisChatClientError)?.serverFailure?.message ?? chatCopy(.turnStopped)
        case .failedAfterAcceptance:
            turnRecovery?.clearRememberedTurn(epoch: sessionEpoch)
            finishActivePreAckSubmission(id: submissionRegistrationID)
            dismissTurnNotice()
            actionError = message(for: error)
            // The message is stored and unanswered, so nothing is sent again by itself. Its words go back into a free
            // box with their Home message, as a new draft; beside anything newer they stay only in the conversation.
            if homeRefusal != nil, homeFollowUp == nil,
               ChatSteeringContinuationPolicy.composerIsFree(
                   composerText: composerDraft.value.text, hasPendingAttachments: !pendingAttachments.isEmpty
               ) {
                composerDraft.value.replace(with: retry.text)
                composerPressClaim = nil
                var line = retry.press?.homeFollowUp
                line?.words = retry.text
                homeFollowUp = line
            }
        case .deferRecoveryUntilActive(let pendingSessionID):
            streamingText = ""
            let resolvedSessionID = pendingSessionID ?? retry.sessionID ?? sessionID
            let pending = PendingDispatchedSubmission(
                sessionID: resolvedSessionID,
                text: retry.text,
                attachments: retry.attachments,
                uploadedAttachmentIDs: uploadedAttachmentIDs,
                visualFrame: retry.visualFrame,
                draftRevision: draftRevision,
                priorServerMessageIDs: priorServerMessageIDs,
                press: retry.press
            )
            if activePreAckSubmissionID == submissionRegistrationID {
                activePreAckSubmissionID = nil
            }
            // Record pending recovery atomically before waking any recreated model waiting on pre-ack handoff.
            let published = turnRecovery?.publishPendingSubmission(
                sessionID: resolvedSessionID,
                payload: pending,
                submissionID: submissionRegistrationID,
                epoch: sessionEpoch
            ) ?? true
            if published {
                pendingDispatchedSubmission = pending
            }
        case .verifyDispatchedSubmission(let pendingSessionID):
            streamingText = ""
            let resolvedSessionID = pendingSessionID ?? retry.sessionID ?? sessionID
            let pending = PendingDispatchedSubmission(
                sessionID: resolvedSessionID,
                text: retry.text,
                attachments: retry.attachments,
                uploadedAttachmentIDs: uploadedAttachmentIDs,
                visualFrame: retry.visualFrame,
                draftRevision: draftRevision,
                priorServerMessageIDs: priorServerMessageIDs,
                press: retry.press
            )
            if activePreAckSubmissionID == submissionRegistrationID {
                activePreAckSubmissionID = nil
            }
            let published = turnRecovery?.publishPendingSubmission(
                sessionID: resolvedSessionID,
                payload: pending,
                submissionID: submissionRegistrationID,
                epoch: sessionEpoch
            ) ?? true
            if published {
                pendingDispatchedSubmission = pending
                await resolvePendingDispatchedSubmissionIfNeeded()
            }
        case .failedBeforeAcceptance:
            if activePreAckSubmissionID == submissionRegistrationID {
                activePreAckSubmissionID = nil
            }
            guard isSessionValid, !ChatSteeringContinuationPolicy.isAuthInvalidationError(error) else {
                _ = turnRecovery?.finishPreAckSubmission(id: submissionRegistrationID, epoch: sessionEpoch)
                return
            }
            let failureMessage = message(for: error)
            // Where only Retry still holds the question, the notice says what it needs.
            let retryMessage = homeRefusal.map { chatCopy(Self.homeRetryNotice($0)) } ?? failureMessage
            let undispatched = PendingDispatchedSubmission(
                sessionID: retry.sessionID ?? sessionID,
                text: retry.text,
                attachments: retry.attachments,
                visualFrame: retry.visualFrame,
                draftRevision: draftRevision,
                priorServerMessageIDs: [],
                failureMessage: retryMessage,
                press: retry.press
            )
            // The submission stays registered while this awaits the network, so the composer cannot send and a
            // recreated model keeps waiting instead of recovering the same refusal a second time. The running turn
            // is shown, but the text is only ever queued behind it as its own turn or kept for the owner.
            let runningTurnAttached = await attachRunningTurnAfterRefusal(error, undispatched: undispatched)
            guard isSessionValid else {
                _ = turnRecovery?.finishPreAckSubmission(id: submissionRegistrationID, epoch: sessionEpoch)
                return
            }
            if lifecycle.isObservationSuspended {
                // Single-owner handoff: rejected automatically if lease expiry already published or a newer
                // retry/send/dismiss superseded this submission in the same epoch.
                _ = turnRecovery?.publishUndispatchedRetry(
                    undispatched,
                    submissionID: submissionRegistrationID,
                    epoch: sessionEpoch
                )
                return
            }
            let ownsFailure = turnRecovery?.finishPreAckSubmission(id: submissionRegistrationID, epoch: sessionEpoch) ?? true
            guard ownsFailure else { return }
            if retry.press?.mailSelection != nil {
                keepMailQuestion(undispatched)
                return
            }
            // Restoring is only allowed while the composer is untouched, so a newer draft is never consumed or replaced.
            // A 409 alone never queues anything, and neither does the lookup that shows the running reply: only the
            // server's typed busy confirmation for this exact session and submission, under the shared idempotency key,
            // does. The wire carries none yet, so today every refusal keeps the whole request. The one confirmation
            // feeds both delayed replays, the automatic queue below and the owner's Retry, so they cannot disagree.
            let confirmedBusy = confirmedBusyCollision(after: error, sessionID: undispatched.sessionID, submissionID: submissionID)
            let outcome = ChatSteeringContinuationPolicy.refusedTurnOutcome(
                refusedSessionID: undispatched.sessionID,
                refusedSubmissionID: submissionID,
                confirmedBusy: confirmedBusy,
                currentSessionID: sessionID,
                runningTurn: runningTurnAttached ? lifecycle.activeTurn : nil,
                isSessionValid: isSessionValid,
                hasAttachments: !undispatched.attachments.isEmpty,
                hasVisualFrame: undispatched.visualFrame != nil,
                alreadyQueuedAfterRefusal: queuedAfterRefusal
            )
            if outcome == .queueAsNextTurn, restoreDraftIfUntouched(undispatched) != nil {
                actionError = nil
                steer(intent: .newTurnAfterRunningTurn)
                return
            }
            var failed = retry
            failed.restoredDraftRevision = restoreDraftIfUntouched(undispatched)
            // Remembered only for this exact confirmed refusal, so Retry may wait behind this very reply, once. Without
            // the confirmation Retry is the owner's, and it opens when the reply has ended.
            failed.busyRefusal = runningTurnAttached
                ? ChatSteeringContinuationPolicy.busyRefusal(
                    confirmedBusy: confirmedBusy,
                    refusedSessionID: undispatched.sessionID,
                    refusedSubmissionID: submissionID,
                    runningTurn: lifecycle.activeTurn,
                    alreadyQueuedAfterRefusal: queuedAfterRefusal
                )
                : nil
            dismissTurnNotice()
            actionError = failureMessage
            failedTurn = failed
            // Words back in the box go with the next Send, Home message included. Otherwise only Retry holds them.
            if homeRefusal != nil {
                if failed.restoredDraftRevision != nil {
                    failedTurn = nil
                    turnRecovery?.clearUndispatchedRetry(epoch: sessionEpoch)
                } else {
                    actionError = retryMessage
                }
            }
        case .draftAlreadySent(let refusal):
            if activePreAckSubmissionID == submissionRegistrationID {
                activePreAckSubmissionID = nil
            }
            await settleDraftAlreadySent(
                refusal,
                request: PendingDispatchedSubmission(
                    sessionID: retry.sessionID ?? sessionID,
                    text: retry.text,
                    attachments: retry.attachments,
                    uploadedAttachmentIDs: uploadedAttachmentIDs,
                    visualFrame: retry.visualFrame,
                    draftRevision: draftRevision,
                    priorServerMessageIDs: [],
                    press: retry.press
                ),
                submission: submission,
                acceptedRevision: sentRevision,
                registrationID: submissionRegistrationID,
                steering: nil
            )
        case .submissionReceived(let receipt):
            if activePreAckSubmissionID == submissionRegistrationID {
                activePreAckSubmissionID = nil
            }
            await settleSubmissionReceived(
                receipt,
                request: PendingDispatchedSubmission(
                    sessionID: retry.sessionID ?? sessionID,
                    text: retry.text,
                    attachments: retry.attachments,
                    uploadedAttachmentIDs: uploadedAttachmentIDs,
                    visualFrame: retry.visualFrame,
                    draftRevision: draftRevision,
                    priorServerMessageIDs: [],
                    press: retry.press
                ),
                submission: submission,
                acceptedRevision: sentRevision,
                registrationID: submissionRegistrationID,
                steering: nil
            )
        case .submissionConflict:
            if activePreAckSubmissionID == submissionRegistrationID {
                activePreAckSubmissionID = nil
            }
            keepUnprovenSubmission(
                request: PendingDispatchedSubmission(
                    sessionID: retry.sessionID ?? sessionID,
                    text: retry.text,
                    attachments: retry.attachments,
                    uploadedAttachmentIDs: uploadedAttachmentIDs,
                    visualFrame: retry.visualFrame,
                    draftRevision: draftRevision,
                    priorServerMessageIDs: [],
                    press: retry.press
                ),
                submission: submission,
                registrationID: submissionRegistrationID,
                steering: nil
            )
        case .cancelledBeforeDispatch:
            if activePreAckSubmissionID == submissionRegistrationID {
                activePreAckSubmissionID = nil
            }
            guard isSessionValid, !ChatSteeringContinuationPolicy.isAuthInvalidationError(error) else {
                _ = turnRecovery?.finishPreAckSubmission(id: submissionRegistrationID, epoch: sessionEpoch)
                return
            }
            let failureMessage = Self.preDispatchCancellationMessage
            let undispatched = PendingDispatchedSubmission(
                sessionID: retry.sessionID ?? sessionID,
                text: retry.text,
                attachments: retry.attachments,
                visualFrame: retry.visualFrame,
                draftRevision: draftRevision,
                priorServerMessageIDs: [],
                failureMessage: failureMessage,
                press: retry.press
            )
            if lifecycle.isObservationSuspended {
                // Single-owner handoff: if lease expiry already published this retry, this late unwind is a no-op
                // and cannot resurrect old text/attachments/visual after dismiss, Retry, newer draft, or newer send.
                _ = turnRecovery?.publishUndispatchedRetry(
                    undispatched,
                    submissionID: submissionRegistrationID,
                    epoch: sessionEpoch
                )
                return
            }
            let ownsFailure = turnRecovery?.finishPreAckSubmission(id: submissionRegistrationID, epoch: sessionEpoch) ?? true
            guard ownsFailure else { return }
            if retry.press?.mailSelection != nil {
                keepMailQuestion(undispatched)
                return
            }
            var failed = retry
            failed.restoredDraftRevision = restoreDraftIfUntouched(undispatched)
            dismissTurnNotice()
            actionError = failureMessage
            failedTurn = failed
        case .verifyHistory(let turn):
            streamingText = ""
            turnRecovery?.clearRememberedTurn(matching: turn, epoch: sessionEpoch)
            finishActivePreAckSubmission(id: submissionRegistrationID)
            // A waiting email question or armed Home question goes after this reply, so a reply the server still runs
            // is followed again.
            await resolveUnconfirmedTurn(turn, shouldDiscoverActive: hasQuestionAfterReply)
        }
    }

    /// A question about an email that did not go waits apart, with its email and the reason, where a rebuilt screen
    /// still finds it, until Retry or Dismiss. It is never restored to the composer.
    private func keepMailQuestion(_ request: PendingDispatchedSubmission) {
        dismissTurnNotice()
        actionError = nil
        keepRequest(request)
    }

    /// The server refused this request because that revision of the shared draft was already sent (`draft_already_sent`),
    /// and stored nothing for it. This is not a busy turn: it is never queued, replayed or retried. The stored message
    /// decides what it means. The same text and attachments mean the first request got through and only its answer was
    /// lost, so nothing more is sent and the owner is told so. Anything else is not provably this text, so it goes back to
    /// the owner whole (the failed request for a send, the composer for a steer) with a plain notice, and only the owner's
    /// own Send or Retry can send it, under a fresh revision. The shared draft is released at the refused revision, so
    /// that next send reads the server's current one instead of repeating this one.
    ///
    /// A refusal that names a newer current revision (`superseded_composite`) means the draft this was made from went out
    /// first and the server stored nothing for the composite. It is never settled as sent: with this device's own
    /// evidence that the composite was exactly that draft plus one passage or several, the earlier part is the message that
    /// was sent and the passages stay in the shared draft, so nothing is kept. Without that evidence the whole text is kept
    /// apart, never in the composer and never sent again by itself, for a send and a steer alike. The draft is read again
    /// from the revision the server named, so a newer edit and the remaining passage are both met there.
    private func settleDraftAlreadySent(
        _ refusal: DraftAlreadySent,
        request: PendingDispatchedSubmission,
        submission: JarvisSharedChatDraft.Submission?,
        acceptedRevision: Int?,
        registrationID: UUID?,
        steering: ChatSteeringContinuationPolicy.FollowUpIntent?
    ) async {
        func releaseRegistration() -> Bool {
            guard let registrationID else { return true }
            return turnRecovery?.finishPreAckSubmission(id: registrationID, epoch: sessionEpoch) ?? true
        }
        guard isSessionValid else {
            _ = releaseRegistration()
            return
        }
        let page = await historyPageForDraftRefusal()
        guard isSessionValid else {
            _ = releaseRegistration()
            return
        }
        let outcome = ChatDraftAlreadySentPolicy.outcome(
            for: refusal,
            submittedText: request.text,
            submittedAttachmentIDs: request.uploadedAttachmentIDs,
            carriesFrame: request.visualFrame != nil,
            sentDraft: sharedDraft?.evidence(for: submission),
            history: page
        )
        guard releaseRegistration() else { return }
        switch outcome {
        case .supersededComposite(let provenSplit):
            // Never marked sent, never put back and never sent again: the earlier draft went out once and the server
            // stored nothing for this composite. The shared draft is read again from the revision the server named,
            // so the passage that remains and anything the owner typed meanwhile are met there as the usual choice.
            if provenSplit {
                actionError = nil
                turnNotice = chatCopy(.draftSupersededSent)
            } else {
                dismissTurnNotice()
                keepUnprovenRequest(request, notice: .draftSupersededApart)
            }
            sharedDraft?.finish(submission, acceptedRevision: acceptedRevision, supersededBy: refusal.currentRevision)
        case .alreadySent(let messageID):
            for attachment in request.attachments { uploadedAttachmentIDs[attachment.id] = nil }
            sharedDraft?.finish(submission, acceptedRevision: acceptedRevision)
            actionError = nil
            if steering != nil {
                turnMessageIDs.insert(messageID)
            } else if refusal.turnId != nil {
                // The first request started a turn that may still be answering: show it, never start another.
                _ = await reattachActiveTurnIfNeeded(preferredSessionID: refusal.sessionId ?? request.sessionID)
                guard isSessionValid else { return }
            }
            turnNotice = chatCopy(.draftAlreadySent)
        case .keepForOwner(let reason):
            dismissTurnNotice()
            let placement: ChatFailedRequestPlacement
            if let steering {
                placement = restoreUnsentFollowUp(
                    text: request.text, attachments: request.attachments, visualFrame: request.visualFrame,
                    draftRevision: request.draftRevision, sessionID: request.sessionID, intent: steering,
                    press: request.press
                )
            } else {
                var failed = FailedTurn(text: request.text, attachments: request.attachments, visualFrame: request.visualFrame)
                failed.restoredDraftRevision = restoreDraftIfUntouched(request)
                failed.press = request.press
                failed.sessionID = request.sessionID
                placement = failed.restoredDraftRevision != nil ? .backInComposer : .keptApart
                failedTurn = failed
            }
            actionError = chatCopy(reason.copyKey(placement: placement))
            // After the text is back in the composer, so the shared draft sees it as the owner's newer edit.
            sharedDraft?.finish(submission, acceptedRevision: acceptedRevision)
        }
    }

    /// The server answered `submission_received`: it already stored a message under this press's id. That is proof of
    /// storage only, and only when the answer names the conversation and route this press really posted to. Then the
    /// words are in the conversation and nothing is sent again; the transcript is refreshed so the owner sees them, and
    /// the reply is followed only when the server says it is still attachable. It never touches the composer, a newer
    /// edit or newer attachments. Any other answer is not proof and keeps the whole request with its owner.
    private func settleSubmissionReceived(
        _ receipt: ChatSubmissionReceipt,
        request: PendingDispatchedSubmission,
        submission: JarvisSharedChatDraft.Submission?,
        acceptedRevision: Int?,
        registrationID: UUID?,
        steering: ChatSteeringContinuationPolicy.FollowUpIntent?
    ) async {
        guard case .storedHere? = request.press?.verdict(for: receipt) else {
            keepUnprovenSubmission(
                request: request, submission: submission, registrationID: registrationID, steering: steering
            )
            return
        }
        let owns = registrationID.map { turnRecovery?.finishPreAckSubmission(id: $0, epoch: sessionEpoch) ?? true } ?? true
        guard isSessionValid, owns else { return }
        if let headline = request.press?.homeFollowUp?.headline { homeQuotes[receipt.messageID] = headline }
        for attachment in request.attachments { uploadedAttachmentIDs[attachment.id] = nil }
        sharedDraft?.finish(submission, acceptedRevision: acceptedRevision)
        if failedTurn == nil { actionError = nil }
        _ = await historyPageForDraftRefusal()
        guard isSessionValid else { return }
        if receipt.turnID != nil {
            _ = await reattachActiveTurnIfNeeded(preferredSessionID: receipt.sessionID)
            guard isSessionValid else { return }
        }
        if receipt.kind == .steer, activeMessageID == receipt.sourceTurnID {
            turnMessageIDs.insert(receipt.messageID)
        }
        turnNotice = chatCopy(.draftAlreadySent)
    }

    /// The server answered about this press's id but the answer is not proof that this press was stored here (a
    /// different conversation, route or reply, or the same id with other words). Nothing is sent again and nothing is
    /// assumed: the request is kept apart, whole, with its id, where the recovery owner holds it, and only the owner's
    /// Retry sends it. It never returns to the composer, so it never becomes an ordinary shared draft.
    private func keepUnprovenSubmission(
        request: PendingDispatchedSubmission,
        submission: JarvisSharedChatDraft.Submission?,
        registrationID: UUID?,
        steering: ChatSteeringContinuationPolicy.FollowUpIntent?
    ) {
        let owns = registrationID.map { turnRecovery?.finishPreAckSubmission(id: $0, epoch: sessionEpoch) ?? true } ?? true
        guard isSessionValid, owns else { return }
        dismissTurnNotice()
        keepUnprovenRequest(request, notice: ChatHeldPress.unprovenCopyKey(placement: .keptApart))
        sharedDraft?.finish(submission, acceptedRevision: nil)
    }

    /// The conversation's newest page, which shows the message the refusal names. Applied to the transcript so the
    /// owner sees it too; nil when it could not be read, which keeps the text with the owner.
    private func historyPageForDraftRefusal() async -> ChatHistoryPage? {
        if let page = await refreshHistory(.afterTurn) { return page }
        guard let client, !Task.isCancelled, isSessionValid else { return nil }
        guard let page = try? await client.history() else { return nil }
        guard !Task.isCancelled, isSessionValid else { return nil }
        apply(page, replacing: false, voiceOnly: false)
        return page
    }

    /// The typed evidence that a refusal was this conversation still answering, for this exact session and submission.
    /// The backend answers every 409 on `POST /turns` with the same untyped `{error}` body and returns no submission
    /// identity, so nothing on the wire can confirm it yet and this stays nil until the backend pin adds those fields.
    private func confirmedBusyCollision(
        after error: any Error,
        sessionID: String?,
        submissionID: UUID?
    ) -> ChatSteeringContinuationPolicy.ConfirmedBusyCollision? {
        nil
    }

    /// A 409 on a new turn means this conversation is still answering something another device (Windows) started.
    /// Shows that turn, pinned to the session that refused the send, so the owner sees what is blocking the request.
    /// Showing it decides nothing about the owner's text: the caller keeps it whole unless typed evidence confirms the
    /// busy collision, after rechecking the account session because this awaits the network.
    private func attachRunningTurnAfterRefusal(_ error: any Error, undispatched: PendingDispatchedSubmission) async -> Bool {
        guard ChatSteeringContinuationPolicy.shouldAttachRunningTurn(after: error, refusedSessionID: undispatched.sessionID) else {
            return false
        }
        return await reattachActiveTurnIfNeeded(preferredSessionID: undispatched.sessionID) == .attached
    }

    /// Reconciles an ambiguous transport drop after `POST /turns` was dispatched by checking active turns and paged
    /// session-scoped history for the exact submission session via `ChatDispatchedSubmissionReconciler`. Never
    /// replaces the unified timeline with a session slice, never automatically reposts, preserves recovery across
    /// offline/failed reads and unanswered owner rows, and never clobbers a newer draft.
    private func resolvePendingDispatchedSubmissionIfNeeded() async {
        guard isSessionValid, !lifecycle.isObservationSuspended else { return }
        adoptSharedTurnRecovery()
        let pending = pendingDispatchedSubmission ?? turnRecovery?.pendingSubmission(epoch: sessionEpoch)
        let descriptor = pending.map {
            PendingDispatchedSubmissionDescriptor(
                sessionID: $0.sessionID,
                text: $0.text,
                submittedAttachmentIDs: $0.uploadedAttachmentIDs,
                priorMessageIDs: $0.priorServerMessageIDs,
                press: $0.press
            )
        }
        let reconciliation = await ChatDispatchedSubmissionReconciler.reconcile(
            pending: descriptor,
            fallbackSessionID: lifecycle.pendingSubmissionSessionID ?? sessionID,
            isSending: { self.lifecycle.isSending },
            isSuspended: { !self.isSessionValid || self.lifecycle.isObservationSuspended },
            listActiveTurns: {
                guard let client = self.client else { return nil }
                return try? await client.listActiveTurns()
            },
            reattachActiveTurn: { targetSessionID in
                await self.reattachActiveTurnIfNeeded(preferredSessionID: targetSessionID)
            },
            fetchSessionHistoryPage: { targetSessionID, before in
                await self.fetchSessionHistoryPageForReconciliation(sessionID: targetSessionID, before: before)
            }
        )
        guard !Task.isCancelled, isSessionValid, !lifecycle.isObservationSuspended else { return }
        switch reconciliation {
        case .deferred:
            return
        case .storedHere(let receipt):
            // The server named this very press (the opening Send of a running turn, or a stored message with its id), in
            // the conversation and turn it posted to. That proves the words are stored and nothing else: nothing is sent
            // again, the unconfirmed notice goes, and the transcript shows the message. Whatever the owner has typed or
            // attached since stays exactly where it is, and no new notice is made up.
            guard let pending, case .storedHere? = pending.press?.verdict(for: receipt) else { return }
            if let headline = pending.press?.homeFollowUp?.headline { homeQuotes[receipt.messageID] = headline }
            clearPendingSubmissionRecovery()
            for attachment in pending.attachments { uploadedAttachmentIDs[attachment.id] = nil }
            unconfirmedTurnID = nil
            if ChatFollowingEffects(holdsFailedRequest: failedTurn != nil).mayReplaceNotice {
                turnNotice = nil
                actionError = nil
            }
            _ = await historyPageForDraftRefusal()
            guard isSessionValid, !lifecycle.isObservationSuspended else { return }
            if let turnID = receipt.turnID {
                _ = await reattachActiveTurnIfNeeded(
                    preferredSessionID: receipt.sessionID,
                    exactTurn: ActiveChatTurn(sessionId: receipt.sessionID, messageId: turnID)
                )
            }
        case .reattached:
            let following = ChatFollowingEffects(
                holdsFailedRequest: failedTurn != nil,
                holdsPendingRequest: pendingDispatchedSubmission != nil
                    || turnRecovery?.pendingSubmission(epoch: sessionEpoch) != nil
            )
            if following.releasesRecoveryFlag { clearPendingSubmissionRecovery() }
            if following.mayReplaceNotice { dismissTurnNotice() }
        case .activeTurnFound:
            // The reply being followed may answer this request or be another device's turn: the active-turn list did not
            // name this press (an older server names none at all). Following it settles nothing, so the request is kept
            // apart, whole, where the recovery owner holds it, and is never sent again by itself. Retry opens when the
            // reply ends.
            guard let pending else { return }
            keepUnprovenAfterReconciliation(
                pending, notice: ChatDispatchedSubmissionReconciliation.activeTurnCopyKey(placement: .keptApart)
            )
        case .sameWordsFound:
            // The history did not name this press, so matching words never prove this device sent them: another device,
            // an older server that stores no ids, or Dan repeating himself on purpose writes the same words. The request
            // is kept apart, whole, and is never sent again by itself.
            guard let pending else { return }
            keepUnprovenAfterReconciliation(
                pending, notice: ChatDispatchedSubmissionReconciliation.sameWordsCopyKey(placement: .keptApart)
            )
            if isSessionValid && !lifecycle.isObservationSuspended {
                _ = await refreshHistory(.afterTurn)
            }
        case .unknown:
            // Failed read or no positive correlation: keep recovery pending for the next activation without retry.
            guard ChatFollowingEffects(holdsFailedRequest: failedTurn != nil).mayReplaceNotice else { return }
            actionError = nil
            turnNotice = chatCopy(.turnUnconfirmed)
        case .absent:
            guard let pending else {
                guard ChatFollowingEffects(holdsFailedRequest: failedTurn != nil).mayReplaceNotice else { return }
                actionError = nil
                turnNotice = chatCopy(.turnUnconfirmed)
                return
            }
            // Nothing was found at the read, but the post may still be on its way to the server, so the request is kept
            // apart under its own id and never returns as an ordinary draft.
            keepUnprovenAfterReconciliation(pending, notice: ChatHeldPress.unprovenCopyKey(placement: .keptApart))
        }
    }

    /// Settles the unconfirmed request by keeping it apart in the recovery owner, in the same step that empties the
    /// unconfirmed slot, so a model rebuilt meanwhile never keeps it a second time. What the owner has typed or attached
    /// since is not touched, and the words never reach the composer or the shared draft.
    private func keepUnprovenAfterReconciliation(
        _ pending: PendingDispatchedSubmission, notice: JarvisChatLocalizationKey
    ) {
        keepUnprovenRequest(pending, notice: notice, fromPending: true)
        clearPendingSubmissionRecovery()
        unconfirmedTurnID = nil
        if ChatFollowingEffects(holdsFailedRequest: failedTurn != nil).mayReplaceNotice {
            turnNotice = nil
            actionError = nil
        }
    }

    private func fetchSessionHistoryPageForReconciliation(sessionID: String, before: String?) async -> ChatHistoryPage? {
        guard let client, isSessionValid, !lifecycle.isObservationSuspended else { return nil }
        do {
            let page = try await client.history(limit: 50, before: before, sessionId: sessionID)
            guard !Task.isCancelled, isSessionValid, !lifecycle.isObservationSuspended else { return nil }
            return page
        } catch {
            return nil
        }
    }

    /// Restores an unconfirmed turn into the composer only when the owner has not typed a newer draft or added
    /// attachments on either the original model or a recreated model after tab switches. A question about an email never
    /// goes back: in the composer it would be a shared draft, or a Steer, without its email.
    private func restoreDraftIfUntouched(_ pending: PendingDispatchedSubmission) -> UUID? {
        guard pendingAttachments.isEmpty, pending.press?.mailSelection == nil else { return nil }
        // Another Home message chosen since stays: these words wait for Retry with their own.
        if let own = pending.press?.homeFollowUp, let newer = homeFollowUp, newer.ref.id != own.ref.id { return nil }
        if let revision = pending.draftRevision,
           composerDraft.value.restore(pending.text, revision: revision) {
            pendingAttachments = pending.attachments
            claimComposer(for: pending.press)
            return revision
        }
        if composerDraft.value.restore(pending.text, revision: initialDraftRevision) {
            pendingAttachments = pending.attachments
            claimComposer(for: pending.press)
            return initialDraftRevision
        }
        return nil
    }

    /// Remembers that the composer holds exactly the words and files of a request that may already be stored, so the
    /// owner's next Send of it, untouched, carries the same submission id and any edit or new attachment starts a new one.
    private func claimComposer(for press: ChatHeldPress?) {
        // A restored draft brings its own Home message back, as chosen again since if it was; one without it is not
        // about a message chosen meanwhile.
        if var own = press?.homeFollowUp {
            if let newer = homeFollowUp, newer.ref != own.ref { own = newer.chosen }
            own.words = composerDraft.value.text
            homeFollowUp = own
        } else {
            holdBackHomeFollowUp()
        }
        composerPressClaim = press.map {
            ChatPressClaim(press: $0, composer: composerDraft.value, attachmentIDs: pendingAttachments.map(\.id))
        }
    }

    /// The press for a Send or Steer pressed from the composer. Read before the composer is consumed.
    private func pressForComposer() -> ChatHeldPress {
        defer { composerPressClaim = nil }
        if let claim = composerPressClaim,
           claim.holds(composer: composerDraft.value, attachmentIDs: pendingAttachments.map(\.id)) {
            return claim.press
        }
        return ChatHeldPress.begin()
    }

    private func handleReattachFailure(
        _ error: any Error,
        token: ChatTurnObservationCoordinator.ObservationToken
    ) async {
        if ChatSteeringContinuationPolicy.isAuthInvalidationError(error) {
            handleSessionInvalidation(authFailure: true)
            return
        }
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
                turnRecovery?.remember(remembered, epoch: sessionEpoch)
            }
        case .stopped:
            turnRecovery?.clearRememberedTurn(epoch: sessionEpoch)
            turnNotice = (error as? JarvisChatClientError)?.serverFailure?.message ?? chatCopy(.turnStopped)
        case .failed:
            turnRecovery?.clearRememberedTurn(epoch: sessionEpoch)
            dismissTurnNotice()
            actionError = message(for: error)
            // A followed reply does not say which message it was about, so Home just reads again.
            if (error as? JarvisChatClientError)?.homeFollowUpRefusal != nil { onHomeFollowUpRefused(nil) }
        case .verifyHistory(let turn, let shouldDiscoverActive):
            streamingText = ""
            turnRecovery?.clearRememberedTurn(matching: turn, epoch: sessionEpoch)
            // A question waiting on this reply follows it once more; a further loss waits for the next read.
            let followsAgain = hasQuestionAfterReply && refollowedTurn != turn
            if followsAgain { refollowedTurn = turn }
            await resolveUnconfirmedTurn(turn, shouldDiscoverActive: shouldDiscoverActive || followsAgain)
        }
    }

    private func resolveUnconfirmedTurn(_ turn: ActiveChatTurn, shouldDiscoverActive: Bool) async {
        guard isSessionValid else { return }
        // Set before the first wait, so the waiting question cannot be taken while this reply is checked.
        turnRecovery?.setUnsettledReply(turn, epoch: sessionEpoch)
        if await refreshHistoryConfirmingTurn(turn.messageId, sessionID: turn.sessionId) {
            guard isSessionValid else { return }
            settleUnsettledReply()
            dismissTurnNotice()
            return
        }
        guard !Task.isCancelled, isSessionValid else { return }
        if shouldDiscoverActive && !lifecycle.isObservationSuspended {
            _ = await reattachActiveTurnIfNeeded(preferredSessionID: turn.sessionId)
            guard !Task.isCancelled, isSessionValid else { return }
            if lifecycle.isSending {
                return
            }
        }
        unconfirmedTurnID = turn.messageId
        turnNotice = chatCopy(.turnUnconfirmed)
    }

    private func settleUnsettledReply() {
        turnRecovery?.setUnsettledReply(nil, epoch: sessionEpoch)
    }

    private func refreshHistoryConfirmingTurn(_ turnID: String, sessionID: String) async -> Bool {
        guard isSessionValid else { return false }
        if let page = await refreshHistory(.afterTurn) {
            guard isSessionValid else { return false }
            return page.confirmsReply(toTurn: turnID, inSession: sessionID)
        }
        guard let client, !Task.isCancelled, isSessionValid else { return false }
        guard let page = try? await client.history() else { return false }
        guard !Task.isCancelled, isSessionValid else { return false }
        if page.confirmsReply(toTurn: turnID, inSession: sessionID) {
            apply(page, replacing: false, voiceOnly: false)
            return true
        }
        return false
    }

    @discardableResult
    private func reattachActiveTurnIfNeeded(
        preferredSessionID: String? = nil,
        exactTurn: ActiveChatTurn? = nil
    ) async -> ChatActiveTurnReattachOutcome {
        guard let client, isSessionValid else { return .noActiveTurn }
        adoptSharedTurnRecovery()
        if lifecycle.isSending { return .attached }
        if lifecycle.isLookingUpActiveTurn || lifecycle.isObservationSuspended { return .busy }
        let candidate = lifecycle.beginActiveTurnLookup()
        guard candidate != .none else { return lifecycle.isSending ? .attached : .noActiveTurn }
        defer { lifecycle.endActiveTurnLookup() }
        do {
            let turn: ActiveChatTurn?
            switch candidate {
            case .none:
                return .noActiveTurn
            case .remembered(let remembered):
                // A remembered turn of another conversation must not move this one when the caller names a session.
                if let preferredSessionID, remembered.sessionId != preferredSessionID { return .noActiveTurn }
                // The server replays this exact reply even if it finished while the app was away.
                turn = remembered
            case .discoverActive(let excluded):
                if let exactTurn {
                    // The server named this exact turn as this press's own, so no other turn of the conversation will do.
                    turn = excluded.contains(exactTurn) ? nil : exactTurn
                } else {
                    let active = try await client.listActiveTurns()
                    guard !Task.isCancelled, isSessionValid, !lifecycle.isObservationSuspended else {
                        return .noActiveTurn
                    }
                    let targetSessionID = preferredSessionID ?? lifecycle.pendingSubmissionSessionID ?? sessionID
                    // Also counts a turn this screen no longer follows: the server would still refuse another beside it.
                    if let unsettled = turnRecovery?.unsettledReply(epoch: sessionEpoch),
                       !active.contains(where: { $0.sessionId == unsettled.sessionId }) {
                        settleUnsettledReply()
                    }
                    turn = ActiveChatTurnSelection.select(
                        turns: active,
                        forSessionID: targetSessionID,
                        excluding: excluded,
                        allowDifferentSessionFallback: false
                    )
                }
            }
            guard let turn,
                  !Task.isCancelled,
                  isSessionValid,
                  !lifecycle.isObservationSuspended,
                  let token = lifecycle.beginReattach(turn: turn) else {
                return .noActiveTurn
            }
            turnRecovery?.remember(turn, epoch: sessionEpoch)
            sessionID = turn.sessionId
            turnMessageIDs = [turn.messageId]
            // Following it now, so its end frees Chat in the usual way.
            settleUnsettledReply()
            resetTurnActivities()
            turnStartedAt = nil
            streamingText = ""
            acknowledgment = nil
            progressUpdates = []
            isCancelling = false
            isReconnecting = false
            syncLifecyclePublishedState()
            // Following a reply is observation: it settles nothing, so a request held for its owner keeps its notice.
            let following = ChatFollowingEffects(holdsFailedRequest: failedTurn != nil)
            if following.mayReplaceNotice {
                dismissTurnNotice()
            } else {
                unconfirmedTurnID = nil
            }
            statusLine = JarvisChatLocalization.string(.thinkingReconnecting, language: appLanguage)
            sendTask = Task { await self.reattach(turn, token: token) }
            if following.mayReplaceNotice { actionError = nil }
            return .attached
        } catch {
            if ChatSteeringContinuationPolicy.isAuthInvalidationError(error) {
                handleSessionInvalidation(authFailure: true)
                return .lookupFailed
            }
            if !Task.isCancelled && isSessionValid && !lifecycle.isObservationSuspended {
                actionError = message(for: error)
            }
            return .lookupFailed
        }
    }

    private func discardOpenVoiceActivity() {
        let open = Set(toolActivities.filter { $0.source == "voice" && $0.outcome == nil }.map(\.id))
        guard !open.isEmpty else { return }
        toolActivities.removeAll { open.contains($0.id) }
        toolStarts = toolStarts.filter { !open.contains($0.key) }
    }

    private func resetTurnActivities() {
        toolActivities.removeAll { $0.source == "chat" }
        let kept = Set(toolActivities.map(\.id))
        toolStarts = toolStarts.filter { kept.contains($0.key) }
        toolEnds = toolEnds.filter { kept.contains($0.key) }
    }

    private func recordToolActivity(_ tool: ChatToolActivity) {
        if let index = toolActivities.firstIndex(where: { $0.id == tool.id }) {
            let previous = toolActivities[index]
            let merged = previous.merging(tool)
            guard previous != merged else { return }
            if previous.outcome == nil && merged.outcome != nil { toolEnds[tool.id] = Date() }
            toolActivities[index] = merged
        } else {
            if tool.outcome == nil { toolStarts[tool.id] = Date() } else { toolEnds[tool.id] = Date() }
            toolActivities.append(tool)
            if toolActivities.count > 128 {
                let removed = toolActivities.removeFirst()
                toolStarts[removed.id] = nil
                toolEnds[removed.id] = nil
            }
        }
    }

    private func confirmsCalendarWrite(for reply: ChatMessage) -> Bool {
        guard let turnID = reply.replyToTurnId else { return false }
        return ChatCalendarReceipt.confirmsWrite(
            turnID: turnID, steeringIDs: Set(messages.filter { $0.sourceTurnID == turnID }.map(\.id)),
            live: toolActivities
        )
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
        submissionRegistrationID: UUID? = nil,
        submittedAttachments: [PendingChatAttachment] = [],
        onAccepted: (() -> Void)? = nil
    ) async throws {
        for try await event in events {
            try Task.checkCancellation()
            guard isSessionValid, lifecycle.activeToken == token else { throw CancellationError() }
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
                let rootTurn: ActiveChatTurn
                switch ackAction {
                case .ignore:
                    throw CancellationError()
                case .continueObserving(let accepted), .detachImmediately(let accepted):
                    rootTurn = accepted
                }
                // Only this phone's own Send, or a message the server stored under the press this phone still holds, settles
                // the held request. A followed turn of another device (even with the same words) never does.
                let heldPress = pendingDispatchedSubmission?.press ?? inFlightDispatchedSubmission?.press
                if onAccepted != nil || submissionRegistrationID != nil || heldPress?.proof(inUserEvent: message) != nil {
                    if let headline = heldPress?.homeFollowUp?.headline { homeQuotes[message.id] = headline }
                    inFlightDispatchedSubmission = nil
                    pendingDispatchedSubmission = nil
                }
                // Persist remembered turn BEFORE ending pre-ack handoff so a waiting recreated model sees it immediately.
                turnRecovery?.remember(rootTurn, epoch: sessionEpoch)
                if let submissionRegistrationID {
                    finishActivePreAckSubmission(id: submissionRegistrationID)
                }
                turnMessageIDs.insert(message.id)
                if wasUnaccepted {
                    // The server takes one reply at a time, so accepting this one shows a lost one is over.
                    if turnRecovery?.unsettledReply(epoch: sessionEpoch)?.sessionId == message.sessionId {
                        settleUnsettledReply()
                    }
                    turnRecovery?.recordOwnedTurn(messageID: rootTurn.messageId, epoch: sessionEpoch)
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
                    sendTask?.cancel()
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
                if admitsReply(message) {
                    var row = JarvisChatRow(message)
                    row.interrupted = true
                    addOrReplace(row)
                }
                streamingText = ""
                // Preserve interim updates across steering within the same turn.
                // An interrupted round can continue with a steering message on the same turn.
            case .continued(let message):
                if admitsReply(message) { addOrReplace(JarvisChatRow(message)) }
                streamingText = ""
            case .superseded:
                streamingText = ""
            case .done(let message):
                if admitsReply(message) {
                    var reply = JarvisChatRow(message)
                    reply.confirmedCalendarWrite = confirmsCalendarWrite(for: message)
                    addOrReplace(reply)
                }
                if let completedTurn = lifecycle.activeTurn {
                    turnRecovery?.clearRememberedTurn(matching: completedTurn, epoch: sessionEpoch)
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
                receipts?.observe(tool)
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

    /// A stream copy never replaces the row that already has this reply's detail.
    private func admitsReply(_ message: ChatMessage) -> Bool {
        replyDetail.admits(
            message, isShown: messages.contains { $0.id == message.id && $0.sessionID == message.sessionId }
        )
    }

    /// Reads the saved replies a turn delivered without their detail, however it ended. Only their rows change. A
    /// suspended observation leaves them to the history read on return.
    private func restoreReplyDetail() {
        guard isSessionValid, !lifecycle.isObservationSuspended, replyDetail.isWaiting, let client else { return }
        Task { [weak self, replyDetail] in
            await replyDetail.restore(read: { try await client.storedMessage(id: $0, sessionId: $1) }) { stored in
                guard let self, self.isSessionValid,
                      self.messages.contains(where: { $0.id == stored.id && $0.sessionID == stored.sessionId }) else {
                    return
                }
                self.addOrReplace(JarvisChatRow(stored))
            }
        }
    }

    @discardableResult
    private func refreshHistory(
        _ refresh: ChatTranscript.Refresh = .normal,
        supersedingGeneration: Int? = nil
    ) async -> ChatHistoryPage? {
        guard isSessionValid else { return nil }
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
            let latest = try await client.history()
            var joined = latest
            var catchUpFailure: (any Error)?
            // While the typed stream runs only Voice rows are taken, so nothing older is read for it.
            if !(refresh == .liveUpdate && isSending) {
                do {
                    joined = try await ChatHistoryPagingState.joiningShownRows(
                        latest,
                        existingServerIDs: historyPaging.joinIDs(
                            shown: messages.filter { $0.sessionID != "local" }.map(\.id)
                        )
                    ) { before in
                        guard !Task.isCancelled, self.isSessionValid,
                              self.historyCoordinator.isCurrentGeneration(generation) else { throw CancellationError() }
                        return try await client.history(before: before)
                    }
                } catch {
                    // The latest page was read. It is shown beside the rows on screen, never in their place, and is not
                    // recorded as joined, so the next read still closes the gap.
                    catchUpFailure = error
                }
            }
            let canApply = supersedingGeneration != nil
                ? historyCoordinator.isCurrentGeneration(generation)
                : historyCoordinator.canApplyPassiveRefresh(generation: generation)
            guard !Task.isCancelled, isSessionValid, canApply else { return nil }
            // The typed stream owns its optimistic rows until it finishes. Voice can still add new rows.
            let voiceOnly = refresh == .liveUpdate && isSending
            // A send that began meanwhile leaves the rows read back to the read after its turn.
            let page = voiceOnly ? latest : joined
            let existingServerIDs = messages.filter { $0.sessionID != "local" }.map(\.id)
            let canReplace = !voiceOnly && optimisticMessageID == nil && catchUpFailure == nil
            let overlaps = ChatHistoryPagingState.latestPageOverlaps(
                incomingIDs: page.messages.map(\.id),
                incomingNextCursor: page.nextCursor,
                existingServerIDs: historyPaging.joinIDs(shown: existingServerIDs)
            )
            if canReplace && !overlaps {
                if supersedingGeneration == nil,
                   historyCoordinator.invalidateOlderLoadForReplacement(generation: generation) {
                    olderLoadTask?.cancel()
                    olderLoadTask = nil
                    isLoadingOlder = historyCoordinator.isLoadingOlder
                }
                apply(page, replacing: true, voiceOnly: false)
                historyPaging.replaceHistory(nextCursor: page.nextCursor, pageIDs: page.messages.map(\.id))
            } else {
                apply(page, replacing: false, voiceOnly: voiceOnly)
                if !voiceOnly {
                    historyPaging.refreshLatestPage(
                        nextCursor: page.nextCursor, pageIDs: overlaps ? page.messages.map(\.id) : []
                    )
                }
            }
            if !voiceOnly {
                historyError = nil
            }
            if let catchUpFailure, let notice = refresh.failureNotice(message(for: catchUpFailure)) {
                actionError = notice
            }
            return page
        } catch {
            let canApply = supersedingGeneration != nil
                ? historyCoordinator.isCurrentGeneration(generation)
                : historyCoordinator.canApplyPassiveRefresh(generation: generation)
            guard !Task.isCancelled, isSessionValid, canApply,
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
        defer { hasReadHistory = true }
        receipts?.observe(page.messages)
        // Only the latest page; an older one cannot hold anything new.
        if !older { JarvisBadges.shared.chatHistory(page, account: badgeAccount) }
        let incoming = page.messages
            .filter { $0.channel == .voice || (!voiceOnly && $0.channel == .chat) }
            .map(JarvisChatRow.init)
        for row in incoming { replyDetail.showed(sessionID: row.sessionID, messageID: row.id) }
        if replacing {
            setMessages(ChatTranscript.merging(incoming, into: [], by: \.order) ?? [])
        } else if let merged = ChatTranscript.merging(incoming, into: messages, by: \.order) {
            setMessages(merged, latestChanged: !older)
        }
        if let confirmed = lifecycle.reconcileHistoryConfirmation(page: page) {
            turnRecovery?.clearRememberedTurn(matching: confirmed, epoch: sessionEpoch)
        }
        // Kept apart from the notice, so a reply whose notice Dan dismissed is still recognised here.
        if let unsettled = turnRecovery?.unsettledReply(epoch: sessionEpoch),
           page.confirmsReply(toTurn: unsettled.messageId, inSession: unsettled.sessionId) {
            settleUnsettledReply()
        }
        if let unconfirmedTurnID,
           page.confirmsReply(
               toTurn: unconfirmedTurnID,
               inSession: pendingDispatchedSubmission?.sessionID ?? lifecycle.pendingSubmissionSessionID ?? sessionID
           ) {
            clearPendingSubmissionRecovery()
            dismissTurnNotice()
        }
        releaseKeptRequestsStored(in: page)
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

    /// A kept request that the stored history now names by its own press id was stored, so it is released without a
    /// notice: its message is in the transcript. Words never release it, and an older server names no press at all. A
    /// kept typed Voice press is named only by its own Voice identity (Voice channel, its conversation, its id and
    /// kind), and the page that names it may also carry the server's "never handed to the model" mark for that press.
    private func releaseKeptRequestsStored(in page: ChatHistoryPage) {
        for kept in keptRequests {
            if kept.payload.press?.proof(in: page) != nil {
                releaseKeptRequest(id: kept.id)
            } else if let receipt = kept.payload.voicePress?.receipt(in: page, epoch: sessionEpoch) {
                applyVoiceReceipt(receipt, toKept: kept.id)
            }
        }
    }

    private func removeMessages(ids: Set<String>) {
        let remaining = messages.filter { !ids.contains($0.id) }
        if remaining.count != messages.count { setMessages(remaining) }
    }

    private func setMessages(_ rows: [JarvisChatRow], latestChanged: Bool = true) {
        let previous = Dictionary(messages.map { ($0.id, $0.toolCalls) }, uniquingKeysWith: +)
        let live = Dictionary(grouping: toolActivities, by: \.messageId)
        let values = rows.map { row in
            var value = row
            value.homeQuote = homeQuotes[row.id] ?? row.homeQuote
            value.toolCalls = ChatToolPlacement.reconciled(row.toolCalls, previous: previous[row.id] ?? [], live: (live[row.id] ?? []).filter { $0.source == row.channel.rawValue })
            return value
        }
        placement = ChatToolPlacement(messages: values.map {
            .init(id: $0.id, sessionID: $0.sessionID, channel: $0.channel, role: $0.role,
                  tools: $0.toolCalls, interrupted: $0.interrupted,
                  sourceTurnID: $0.sourceTurnID, replyToTurnID: $0.replyToTurnID, isLiveSpeech: $0.isLiveSpeech)
        })
        renderedRows = values.map { message in
            RenderedChatRow(message: message, replyTools: placement.replies[message.id] ?? [],
                            unansweredTools: placement.unanswered[message.id] ?? [],
                            saidAloud: placement.saidAloud.contains(message.id))
        }
        if latestChanged { latestHistoryRevision += 1 }
        messages = values
    }

    private func message(for error: any Error) -> String {
        // A Home message refused mid-stream is named by its code, in the words for a reply that never came.
        if case .serverEvent(_, _)? = error as? JarvisChatClientError,
           let refusal = (error as? JarvisChatClientError)?.homeFollowUpRefusal {
            return chatCopy(refusal == .stale ? .homeFollowUpStaleReply : .homeFollowUpUnavailableReply)
        }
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
            // Only reached when the refusal could not be settled against the conversation (the app was away): the text
            // is kept and nothing proves it was sent.
            case .draftAlreadySent: chatCopy(.draftSentUnconfirmed)
            // Likewise for an answer about a press that could not be settled: nothing is sent again, the text is kept.
            case .submissionReceived, .submissionConflict: chatCopy(.submissionUnproven)
            case .homeFollowUpRefused(.stale): chatCopy(.homeFollowUpStale)
            case .homeFollowUpRefused(.unavailable): chatCopy(.homeFollowUpUnavailable)
            case .homeFollowUpRefused(.unsupported): chatCopy(.homeFollowUpUnsupported)
            case .mailSelectionUnavailable: chatCopy(.mailSelectionUnavailable)
            default: chatCopy(.errTurn)
            }
        } else if error is ConversationUnidentified {
            chatCopy(.conversationUnidentified)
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

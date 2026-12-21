import Foundation
import JarvisCore
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers
import UIKit

enum JarvisChatScreenMetrics {
    static let chatMessageMaximumWidth: CGFloat = 360
    static let chatComposerSpacing: CGFloat = 10
    static let chatComposerTextInset: CGFloat = 14
    static let chatUserBubbleBorderOpacity: Double = 0.34
    static let chatUserBubbleBorderWidth: CGFloat = 1
    static let chatSheetCornerRadius: CGFloat = 28
    static let chatGlassOpacity: CGFloat = 0.16
    static let chatBubbleVerticalInset: CGFloat = 4
    static let chatComposerPhotoSize: CGFloat = 76
    static let chatMessagePhotoSize: CGFloat = 220
    static let chatMergePreviewMaxHeight: CGFloat = 160
    static let chatPhotoCompressionQuality: CGFloat = 0.88
}

/// One area for approvals, background work and notifications.
enum ActivitySheetKind: String, Identifiable {
    case activity

    var id: String { rawValue }
}

private enum ChatSheet: Identifiable {
    case activity(ActivitySheetKind)
    case nativeResult(ChatNativeResult)

    var id: String {
        switch self {
        case .activity(let kind): "activity-\(kind.id)"
        case .nativeResult(let result): "native-\(result.blockId)"
        }
    }
}

private struct ExpandedChatBlock: Identifiable {
    let block: ChatBlock
    let nativeResult: ChatNativeResult?

    var id: String { block.id }
}

/// Compute the draft-dependent controls inside this view, not inside the transcript's parent.
private struct JarvisChatComposerEditor<Content: View>: View {
    @Bindable var draft: ChatComposerDraft
    @ViewBuilder let content: (Binding<ComposerDraft>) -> Content

    var body: some View { content($draft.value) }
}

/// Live `@MainActor` reference box so long-lived serialized warm-open closures always read the latest
/// SwiftUI props (`replyTarget`, `replyOpenRevision`, `isActiveSession`, `notificationContextError`)
/// without capturing a stale value-type `JarvisChatScreen` snapshot.
@MainActor
private final class ChatWarmOpenLiveContext {
    var isActiveSession: Bool
    var replyTarget: JarvisReplyNotificationTarget?
    var replyOpenRevision: Int
    var notificationContextError: String?
    var onReplyTargetOpened: ((Int) -> Void)?

    init(
        isActiveSession: Bool,
        replyTarget: JarvisReplyNotificationTarget?,
        replyOpenRevision: Int,
        notificationContextError: String?,
        onReplyTargetOpened: ((Int) -> Void)?
    ) {
        self.isActiveSession = isActiveSession
        self.replyTarget = replyTarget
        self.replyOpenRevision = replyOpenRevision
        self.notificationContextError = notificationContextError
        self.onReplyTargetOpened = onReplyTargetOpened
    }
}

struct JarvisChatScreen: View {
    @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.jarvisBackgroundPaused) private var backgroundPaused
    @StateObject private var model: JarvisChatModel
    @State private var presentedSheet: ChatSheet?
    @State private var expandedChatBlock: ExpandedChatBlock?
    @State private var pendingNativeResult: ChatNativeResult?
    @State private var pendingActivityTaskID: String?
    @StateObject private var dictation = ChatDictation()
    @State private var fileImporterPresented = false
    @State private var photosPickerPresented = false
    @State private var showsCameraScreen = false
    @State private var screenShare = ScreenShareSession()
    private var isScreenSharing: Bool { screenShare.state == .live }
    @State private var screenSharePickerToken = 0
    @State private var photoSelection: [PhotosPickerItem] = []
    @State private var composerFocused = false
    @State private var previewedMerge: SharedChatDraftMerge?
    private let initialActivitySheet: ActivitySheetKind?
    private let notificationContextError: String?
    private let replyTarget: JarvisReplyNotificationTarget?
    private let replyOpenRevision: Int
    private let proactiveOpenRevision: Int
    private let onReplyTargetOpened: ((Int) -> Void)?
    private let voiceModel: VoiceScreenModel?
    let onNavigate: (JarvisDestination) -> Void
    @Binding private var handoff: JarvisChatHandoff?
    @EnvironmentObject private var navigation: JarvisNavigationModel
    private let dictationClient: JarvisClient?
    private let screenShareBridge = VoiceScreenShareBridge()
    @State private var expandedTools = Set<String>()
    @State private var selectedTimestampID: String?
    @State private var sendRevision = 0
    @State private var keyboardRevision = 0
    @State private var liveToolsExpanded = true
    @State private var warmOpenOrchestrator: ChatWarmOpenOrchestrator
    @State private var warmOpenContext: ChatWarmOpenLiveContext
    @State private var didOpenInitialActivitySheet = false

    private var reduceMotion: Bool {
        systemReduceMotion || (JarvisChatFeedbackFixtureTransport.isEnabled &&
            ProcessInfo.processInfo.arguments.contains("--ui-test-chat-follow-reduced-motion"))
    }

    init(
        client: JarvisClient?,
        voiceModel: VoiceScreenModel? = nil,
        fixtureMode: Bool = false,
        initialActivitySheet: ActivitySheetKind? = nil,
        startupError: String? = nil,
        notificationContextError: String? = nil,
        replyTarget: JarvisReplyNotificationTarget? = nil,
        replyOpenRevision: Int = 0,
        proactiveOpenRevision: Int = 0,
        onReplyTargetOpened: ((Int) -> Void)? = nil,
        turnRecovery: JarvisChatTurnRecoveryStore? = nil,
        sessionEpoch: Int = 0,
        handoff: Binding<JarvisChatHandoff?> = .constant(nil),
        onNavigate: @escaping (JarvisDestination) -> Void
    ) {
        let chatModel = JarvisChatModel(
            client: client,
            fixtureMode: fixtureMode,
            startupError: startupError,
            replyTarget: replyTarget,
            turnRecovery: turnRecovery,
            sessionEpoch: sessionEpoch
        )
        _model = StateObject(wrappedValue: chatModel)
        dictationClient = client
        self.initialActivitySheet = fixtureMode ? initialActivitySheet : nil
        self.notificationContextError = notificationContextError
        self.replyTarget = replyTarget
        self.replyOpenRevision = replyOpenRevision
        self.proactiveOpenRevision = proactiveOpenRevision
        self.onReplyTargetOpened = onReplyTargetOpened
        self.voiceModel = voiceModel
        self.onNavigate = onNavigate
        _handoff = handoff
        _warmOpenOrchestrator = State(initialValue: ChatWarmOpenOrchestrator(
            initialReplyRevision: replyOpenRevision,
            initialProactiveRevision: proactiveOpenRevision
        ))
        _warmOpenContext = State(initialValue: ChatWarmOpenLiveContext(
            isActiveSession: false,
            replyTarget: replyTarget,
            replyOpenRevision: replyOpenRevision,
            notificationContextError: notificationContextError,
            onReplyTargetOpened: onReplyTargetOpened
        ))
    }

    private var appLanguage: JarvisAppLanguage {
        .default
    }

    private var isActiveAndUnlocked: Bool {
        scenePhase == .active && !backgroundPaused
    }

    private var isActiveSession: Bool {
        isActiveAndUnlocked && !model.isSessionInvalidated
    }

    private var isTurnBusy: Bool {
        model.isSending || model.isAwaitingSharedSubmission
    }

    private var displayedNeedsYouCount: Int {
        let argumentPrefix = "--screenshot-needs-you-count="
        guard model.fixtureMode,
              let argument = ProcessInfo.processInfo.arguments.first(where: { $0.hasPrefix(argumentPrefix) }),
              let count = Int(argument.dropFirst(argumentPrefix.count)),
              (1...99).contains(count) else {
            return model.needsYouCount
        }
        return count
    }

    private func copy(_ key: JarvisChatLocalizationKey) -> String {
        JarvisChatLocalization.string(key, language: appLanguage)
    }

    /// Changes when Chat becomes the active page or a call leaves a new handoff, so both look for one.
    private var voiceHandoffTrigger: [Int] {
        [isActiveSession ? 1 : 0, voiceModel?.typedHandoffRevision ?? 0]
    }

    /// A call that ended or failed leaves the typed words and any "check the conversation" notice here, once. This runs
    /// when Chat appears, when it becomes the active page, and whenever a new handoff arrives under the mini-orb.
    private func adoptVoiceTypedHandoff() {
        guard isActiveSession, let handoff = model.takeVoiceTypedHandoff(from: voiceModel) else { return }
        model.adoptVoiceTypedHandoff(
            handoff,
            notice: handoff.notice.map { JarvisVoiceLocalization.string($0.localizationKey, language: appLanguage) }
        )
    }

    /// Stages who this Chat is for a call started from here, before Voice opens. Only a call that is about to start
    /// takes it: opening a call that is already running (the mini-orb) carries nothing, and a refused navigation
    /// clears it, so it never waits for a later, unrelated Voice open.
    private func openVoice(camera: Bool = false) {
        voiceModel?.stageLaunchOrigin(model.voiceLaunchOrigin())
        if camera { voiceModel?.startsWithCamera = true }
        onNavigate(.voice)
        if navigation.currentDestination != .voice {
            voiceModel?.clearLaunchOrigin()
            if camera { voiceModel?.startsWithCamera = false }
        }
    }

    /// The conversation, the composer and the page chrome are separate types (#2454): one type for all of Chat came
    /// close to the size that overflowed the phone's main-thread stack on other pages.
    private var layout: some View {
        conversation
        .jarvisTypeBoundary()
        .safeAreaInset(edge: .bottom, spacing: 0) {
            composer.jarvisTypeBoundary()
        }
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .navigationBar)
        .onChange(of: notificationContextError, initial: true) { _, error in
            syncWarmOpenContext()
            if let error { model.actionError = error }
        }
        .task(id: isActiveSession && (handoff?.action != nil || (model.isReadyForHandoff && !model.isAwaitingSharedSubmission)) ? handoff?.id : nil) {
            // Observe the root-owned action directly, even when navigation renders
            // Chat before its parent refreshes. Readiness replaces the old 10s poll.
            guard !Task.isCancelled, isActiveSession, let pending = handoff,
                  pending.action != nil || (model.isReadyForHandoff && !model.isAwaitingSharedSubmission) else { return }
            if let photo = pending.mealPhoto {
                // Joins the composer only when it is free; beside any other draft it is a request of its own.
                if model.placeMealPhoto(photo) { composerFocused = true }
                handoff = nil
                return
            }
            let placement = model.placeHandoff(
                pending.text, handoffID: pending.id, sendsAtOnce: pending.action == nil,
                choiceUsesComposer: pending.action != .video, keptFrame: carriedFrame
            )
            if let action = pending.action {
                switch placement {
                case .keepApart:
                    // Live video opens Voice and never joins the draft; its words wait apart from it.
                    keepHandoffApart(pending.text)
                    performPlusAction(action)
                case .keepApartWithChoice:
                    // The model kept the words, and its files will join them, never the draft.
                    performPlusAction(action)
                default:
                    composerFocused = true
                    performPlusAction(action)
                }
            } else {
                switch placement {
                case .sendAtOnce:
                    guard model.canSend else { return }
                    sendMessage()
                case .sendApart:
                    sendHandoffApart(pending.text)
                case .keepApart:
                    keepHandoffApart(pending.text)
                case .nothingToPlace, .holdInComposer, .keepApartWithChoice:
                    break
                }
            }
            if handoff?.id == pending.id { handoff = nil }
        }
        .task(id: isActiveSession) {
            syncWarmOpenContext()
            guard isActiveSession else { return }
            let wasColdLoad = !model.hasLoaded
            let context = warmOpenContext
            let chatModel = model
            let orchestrator = warmOpenOrchestrator
            let shouldContinue = await orchestrator.runActiveResume(
                isActiveSession: { context.isActiveSession },
                isObservationSuspended: { chatModel.isObservationSuspended },
                isSessionInvalidated: { !chatModel.hasValidSession },
                hasReplyTarget: { context.replyTarget != nil },
                currentReplyRevision: { context.replyOpenRevision },
                beforeDrain: {
                    chatModel.warmPiIfNeeded()
                    if !chatModel.hasLoaded {
                        chatModel.prepareForActiveLoad()
                        let outcome = await orchestrator.runColdPrimaryLoad(
                            isSessionInvalidated: { !chatModel.hasValidSession },
                            hasReplyTarget: { context.replyTarget != nil },
                            currentReplyRevision: { context.replyOpenRevision },
                            clearInitialReplyTarget: { chatModel.clearInitialReplyTarget() },
                            loadPrimary: { onReplyTargetApplied in
                                await chatModel.loadPrimaryOutcome(onReplyTargetApplied: onReplyTargetApplied)
                            },
                            onReplyAcknowledged: { acknowledged in
                                context.onReplyTargetOpened?(acknowledged)
                            }
                        )
                        guard outcome == .completed || outcome == .unavailableOrFailed,
                              !Task.isCancelled,
                              context.isActiveSession,
                              !chatModel.isObservationSuspended else {
                            return false
                        }
                        await chatModel.resumeIfSuspended()
                        return !Task.isCancelled
                            && context.isActiveSession
                            && !chatModel.isObservationSuspended
                    } else {
                        await chatModel.resumeIfSuspended()
                        return !Task.isCancelled
                            && context.isActiveSession
                            && !chatModel.isObservationSuspended
                    }
                },
                perform: { kind in
                    await Self.performWarmOpen(kind, model: chatModel, context: context)
                },
                onReplyAcknowledged: { acknowledged in
                    context.onReplyTargetOpened?(acknowledged)
                }
            )
            guard shouldContinue,
                  !Task.isCancelled,
                  isActiveSession,
                  !model.isObservationSuspended else {
                return
            }
            if wasColdLoad {
                if !didOpenInitialActivitySheet, let initialActivitySheet {
                    didOpenInitialActivitySheet = true
                    presentedSheet = .activity(initialActivitySheet)
                }
#if targetEnvironment(simulator)
                // Simulator captures only: `--screenshot-chat-keyboard` opens the keyboard to show the latest message above it.
                if ProcessInfo.processInfo.arguments.contains("--screenshot-chat-keyboard") {
                    try? await Task.sleep(for: .seconds(2))
                    composerFocused = true
                }
#endif
            }
            await model.watchActivity()
        }
        .onChange(of: isActiveSession, initial: true) { _, active in
            syncWarmOpenContext(isActive: active)
            if !active {
                warmOpenOrchestrator.cancelForInactivity()
            }
        }
        .onChange(of: replyOpenRevision) { _, revision in
            syncWarmOpenContext()
            guard warmOpenOrchestrator.noteReplyRevision(revision, hasTarget: replyTarget != nil) else {
                return
            }
            scheduleWarmOpenIfReady()
        }
        .onChange(of: proactiveOpenRevision) { _, revision in
            syncWarmOpenContext()
            guard warmOpenOrchestrator.noteProactiveRevision(revision) else {
                return
            }
            scheduleWarmOpenIfReady()
        }
    }

    private var attachmentPickers: some View {
        layout
        .jarvisTypeBoundary()
        .fileImporter(
            isPresented: $fileImporterPresented,
            allowedContentTypes: [.item],
            allowsMultipleSelection: true,
            onCompletion: importFiles
        )
        .photosPicker(
            isPresented: $photosPickerPresented,
            selection: $photoSelection,
            maxSelectionCount: max(1, model.attachmentCapacity),
            matching: .images
        )
        .onChange(of: photoSelection) { _, selection in
            guard !selection.isEmpty else { return }
            Task { await importPhotos(selection) }
        }
        .fullScreenCover(isPresented: $showsCameraScreen) {
            JarvisCameraScreen { completeCameraPhoto($0) }
        }
        .sheet(item: $presentedSheet, onDismiss: activitySheetDismissed) { sheet in
            switch sheet {
            case .activity(let kind):
                JarvisActivitySheet(model: model, kind: kind) { taskID in
                    pendingActivityTaskID = taskID
                    presentedSheet = nil
                }
                    .jarvisSheetChrome(detents: [.medium, .large], dragIndicator: .visible)
                    .presentationCornerRadius(theme.radius.scaled(JarvisChatScreenMetrics.chatSheetCornerRadius))
            case .nativeResult(let result):
                if let client = dictationClient, !model.isSessionInvalidated {
                    JarvisChatNativeResultSheet(
                        result: result,
                        client: client,
                        language: appLanguage
                    ) {
                        presentedSheet = nil
                    }
                    .jarvisSheetChrome(detents: [.large], dragIndicator: .visible)
                    .presentationCornerRadius(theme.radius.scaled(JarvisChatScreenMetrics.chatSheetCornerRadius))
                } else {
                    EmptyView()
                        .task { presentedSheet = nil }
                }
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { model.suspendObservation() }
        }
        .onChange(of: backgroundPaused) { _, isPaused in
            if isPaused { model.suspendObservation() }
        }
        .onChange(of: replyTarget, initial: true) { _, _ in
            syncWarmOpenContext()
        }
    }

    var body: some View {
        attachmentPickers
        .fullScreenCover(item: $expandedChatBlock, onDismiss: presentPendingNativeResult) { item in
            JarvisChatBlockView(
                block: item.block,
                language: appLanguage,
                showsData: .constant(false),
                hasLead: false,
                leadIsTitle: false,
                isExpanded: true,
                nativeResult: canOpenNativeResults ? item.nativeResult : nil,
                onOpenNativeResult: canOpenNativeResults ? { result in
                    pendingNativeResult = result
                    expandedChatBlock = nil
                } : nil,
                toggleWindow: { expandedChatBlock = nil }
            ) { EmptyView() }
        }
        .jarvisAmbientBackground(transparentNavigationBar: true)
        .jarvisComposerCovered(presentedSheet != nil || expandedChatBlock != nil || showsCameraScreen
            || fileImporterPresented || photosPickerPresented)
        .onAppear {
            adoptVoiceTypedHandoff()
            guard isActiveSession else { return }
            model.warmPiIfNeeded()
        }
        .onChange(of: voiceHandoffTrigger) { _, _ in adoptVoiceTypedHandoff() }
        .onChange(of: liveSource) { _, _ in updateLiveStream() }
        .task(id: isActiveSession) {
            if isActiveSession { await model.sharedDraft?.follow() }
        }
        .task(id: scenePhase) {
            guard scenePhase != .background else { return }
            while !Task.isCancelled {
                let previous = screenShare
                let heartbeat = await screenShareBridge.readHeartbeat()
                guard !Task.isCancelled else { return }
                // A start or stop during the file read takes precedence over the older observation.
                if screenShare == previous {
                    var updated = previous
                    updated.observe(isSharing: heartbeat.isSharing, shareID: heartbeat.shareID)
                    if updated != previous { screenShare = updated }
                }
                do { try await Task.sleep(for: .seconds(1)) } catch { return }
            }
        }
        .background {
            VoiceSystemBroadcastPicker(
                accessibilityLabel: copy(.screenSharePickerLabel),
                presentationToken: screenSharePickerToken
            )
            .frame(width: 1, height: 1) // design-guard: allow numericFrame — hidden system screen-sharing picker
            .opacity(0.01)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
        .onChange(of: navigation.currentDestination) { _, destination in
            if ChatScreenDeparturePolicy.shouldTeardownOnDestinationChange(
                isStillOnChatDestination: destination == .chat
            ) {
                teardownForDeparture()
            }
        }
        .onChange(of: model.isSessionInvalidated) { _, invalidated in
            if ChatScreenDeparturePolicy.shouldTeardownOnSessionInvalidation(
                isSessionInvalidated: invalidated
            ) {
                teardownForDeparture()
            }
        }
        .onDisappear {
            if ChatScreenDeparturePolicy.shouldTeardownOnDisappear(
                isPresentingExpandedBlock: expandedChatBlock != nil,
                isPresentingCamera: showsCameraScreen,
                isStillOnChatDestination: navigation.currentDestination == .chat,
                isSessionInvalidated: model.isSessionInvalidated
            ) {
                teardownForDeparture()
            }
        }
    }

    private func teardownForDeparture() {
        expandedChatBlock = nil
        showsCameraScreen = false
        presentedSheet = nil
        warmOpenContext.isActiveSession = false
        warmOpenOrchestrator.teardown()
        dictation.stop()
        model.suspendObservation()
        model.stopLiveStream()
        if isScreenSharing { stopScreenSharing() }
        nameChatForLiveTrial()
    }

    /// A Live call is started from Settings, so Chat names who it is as it goes there: only for that destination, and
    /// nothing for any other, which also replaces whatever an earlier visit named.
    private func nameChatForLiveTrial() {
        LiveTrialModel.shared.rememberChatOrigin(navigation.currentDestination == .settings ? model.voiceLaunchOrigin() : nil)
    }

    private func syncWarmOpenContext(isActive: Bool? = nil) {
        warmOpenContext.isActiveSession = isActive ?? isActiveSession
        warmOpenContext.replyTarget = replyTarget
        warmOpenContext.replyOpenRevision = replyOpenRevision
        warmOpenContext.notificationContextError = notificationContextError
        warmOpenContext.onReplyTargetOpened = onReplyTargetOpened
    }

    private func retryHistory() {
        syncWarmOpenContext()
        let context = warmOpenContext
        let chatModel = model
        let orchestrator = warmOpenOrchestrator
        Task {
            await chatModel.retryHistory {
                _ = orchestrator.acknowledgeColdReplyIfCurrent(
                    isSessionInvalidated: { !chatModel.hasValidSession },
                    hasReplyTarget: { context.replyTarget != nil },
                    currentReplyRevision: { context.replyOpenRevision },
                    onReplyAcknowledged: { acknowledged in
                        context.onReplyTargetOpened?(acknowledged)
                    }
                )
            }
        }
    }

    private func scheduleWarmOpenIfReady() {
        syncWarmOpenContext()
        let context = warmOpenContext
        let chatModel = model
        _ = warmOpenOrchestrator.scheduleWarmOpenIfReady(
            hasLoaded: chatModel.hasLoaded,
            isActiveSession: { context.isActiveSession },
            isObservationSuspended: { chatModel.isObservationSuspended },
            isSessionInvalidated: { !chatModel.hasValidSession },
            hasReplyTarget: { context.replyTarget != nil },
            currentReplyRevision: { context.replyOpenRevision },
            perform: { kind in
                await Self.performWarmOpen(kind, model: chatModel, context: context)
            },
            onReplyAcknowledged: { acknowledged in
                context.onReplyTargetOpened?(acknowledged)
            }
        )
    }

    @MainActor
    private static func performWarmOpen(
        _ kind: ChatWarmOpenKind,
        model: JarvisChatModel,
        context: ChatWarmOpenLiveContext
    ) async -> ChatWarmOpenOutcome {
        switch kind {
        case .reply:
            guard let target = context.replyTarget else {
                return .unavailableOrFailed
            }
            let outcome = await model.openReplyTarget(target)
            if outcome == .completed, (Task.isCancelled || !context.isActiveSession) {
                return .interrupted
            }
            return outcome
        case .proactive:
            if let error = context.notificationContextError {
                model.actionError = error
                return .completed
            }
            let outcome = await model.openProactiveContext()
            if outcome == .completed, (Task.isCancelled || !context.isActiveSession) {
                return .interrupted
            }
            return outcome
        }
    }

    private var canOpenNativeResults: Bool {
        !model.fixtureMode && dictationClient != nil && !model.isSessionInvalidated
    }

    private func presentPendingNativeResult() {
        guard let result = pendingNativeResult else { return }
        pendingNativeResult = nil
        guard canOpenNativeResults else { return }
        presentedSheet = .nativeResult(result)
    }

    private func activitySheetDismissed() {
        guard let taskID = pendingActivityTaskID else { return }
        pendingActivityTaskID = nil
        navigation.openFactoryTask(taskID)
    }

    private var chatHeader: some View {
        JarvisChatHeader(
            title: JarvisDestination.chat.localizedTitle(language: appLanguage),
            language: appLanguage,
            needsYouCount: displayedNeedsYouCount
        ) {
            presentedSheet = .activity(.activity)
        }
    }

    @ViewBuilder
    private var conversation: some View {
        if model.isLoading && model.messages.isEmpty {
            JarvisStateView(
                title: "Loading",
                isLoading: true,
                loadingTitleInside: true,
                fillsAvailableHeight: true,
                identifier: "chat.history.loading"
            )
            .jarvisPageHeader { chatHeader }
        } else if let error = model.historyError, model.messages.isEmpty {
            JarvisStateView(
                title: "Chat unavailable",
                detail: error,
                systemImage: "wifi.slash",
                fillsAvailableHeight: true,
                identifier: "chat.history.error",
                action: AnyView(JarvisLabelledButton(
                    title: "Retry",
                    isDisabled: model.fixtureMode,
                    hint: model.fixtureMode ? "Retry is unavailable with fixture data." : ""
                ) { retryHistory() }
                )
            )
            .jarvisPageHeader { chatHeader }
        } else {
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(spacing: 0) {
                        LazyVStack(spacing: theme.spacing.large) {
                            if let error = model.historyError {
                                HStack {
                                    Text(error)
                                        .font(JarvisFont.font(.bodySmall))
                                        .foregroundStyle(JarvisStatusRole.failure.color)
                                    Spacer()
                                    JarvisLabelledButton(
                                        title: "Retry",
                                        isDisabled: model.fixtureMode,
                                        hint: model.fixtureMode ? "Retry is unavailable with fixture data." : ""
                                    ) { retryHistory() }
                                }
                            }
                            if model.hasOlderMessages {
                                JarvisLabelledButton(
                                    title: "Load earlier messages",
                                    identifier: "chat.loadOlder",
                                    isBusy: model.isLoadingOlder
                                ) {
                                    Task { await model.loadOlder() }
                                }
                                .frame(maxWidth: .infinity)
                                .jarvisPadding(.bottom, .medium)
                            }
                            ForEach(Array(model.renderedRows.enumerated()), id: \.element.id) { index, row in
                                JarvisChatTranscriptRow(
                                    row: row,
                                    dayDivider: dayDividerLabel(at: index),
                                    appLanguage: appLanguage,
                                    isSending: model.isSending,
                                    expandedTools: $expandedTools,
                                    expandedBlockDataIDs: $model.expandedBlockDataIDs,
                                    selectedTimestampID: $selectedTimestampID,
                                    canOpenNativeResults: canOpenNativeResults,
                                    onExpandBlock: { block, nativeResult in
                                        expandedChatBlock = ExpandedChatBlock(block: block, nativeResult: nativeResult)
                                    },
                                    onOpenNativeResult: { result in
                                        guard canOpenNativeResults else { return }
                                        presentedSheet = .nativeResult(result)
                                    },
                                    loadAttachment: { try await model.attachmentImageData($0) },
                                    timeString: timeString
                                )
                                .id(row.message.id)
                            }
                            if isTurnBusy || !model.streamingText.isEmpty || model.acknowledgment != nil || !model.progressUpdates.isEmpty {
                                JarvisThemeVStack(alignment: .leading, spacing: .small) {
                                    if model.isSending, let startedAt = model.turnStartedAt {
                                        JarvisChatWorkHeader(startedAt: startedAt, isReconnecting: model.isReconnecting,
                                                            language: appLanguage, identifier: "chat.turn.elapsed")
                                    }
                                    if let acknowledgment = model.acknowledgment {
                                        messageBubble(text: acknowledgment, role: .jarvis, messageID: "acknowledgment")
                                    }
                                    ForEach(Array(model.progressUpdates.enumerated()), id: \.offset) { index, text in
                                        messageBubble(text: text, role: .jarvis, messageID: "update-\(index)")
                                    }
                                    if !model.streamingText.isEmpty {
                                        messageBubble(text: model.streamingText, role: .jarvis,
                                                      note: model.isSending ? nil : copy(.turnPartial), messageID: "streaming")
                                            .id("streaming-message")
                                    }
                                    if isTurnBusy { turnStatus }
                                    if model.isSending && liveToolsExpanded && !model.liveTools.isEmpty {
                                        JarvisChatToolActivityList(groups: ChatToolActivityGroup.grouping(model.liveTools),
                                                                  language: appLanguage, identifierPrefix: "chat.live")
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        // Keep the container identifier from replacing individual tool identifiers.
                                        .accessibilityElement(children: .contain)
                                        .accessibilityIdentifier("chat.tools.live")
                                    }
                                }
                                .jarvisTypeBoundary()
                            }
                        }
                        .jarvisPadding(.horizontal, .large)
                        .jarvisPadding(.vertical, .medium)
                        // Keep the 1 pt bottom sentinel outside LazyVStack's large inter-row spacing so
                        // scrolling down to reveal the final timestamp never leaves > bottomTolerance of empty tail.
                        Color.clear
                            .frame(height: 1) // design-guard: allow numericFrame — zero-chrome bottom sentinel for follow-latest alignment
                            .id(JarvisChatFollowLatest.bottomAnchorID)
                            .accessibilityHidden(true)
                    }
                }
                .accessibilityIdentifier("chat.transcript")
                .scrollDismissesKeyboard(.interactively)
                .modifier(JarvisChatFollowLatest(
                    proxy: proxy,
                    contentState: JarvisChatFollowContent(
                        historyRevision: model.latestHistoryRevision,
                        isSending: model.isSending,
                        acknowledgment: model.acknowledgment ?? "",
                        progressUpdates: model.progressUpdates,
                        streamingText: model.streamingText,
                        tools: model.liveTools,
                        isReconnecting: model.isReconnecting,
                        errors: [model.historyError, model.actionError, model.turnNotice]
                    ),
                    layoutState: JarvisChatFollowLayout(
                        liveToolsExpanded: liveToolsExpanded,
                        expandedTools: expandedTools,
                        expandedBlockDataIDs: model.expandedBlockDataIDs,
                        selectedTimestampID: selectedTimestampID,
                        showsNowBar: model.shouldShowNowBar,
                        nowTitle: model.nowTitle,
                        pendingAttachmentCount: model.pendingAttachments.count,
                        composerFocused: composerFocused
                    ),
                    sendRevision: sendRevision,
                    keyboardRevision: keyboardRevision,
                    jumpToLatestTitle: JarvisChatLocalization.string(.jumpToLatest, language: appLanguage),
                    windowIsExpanded: expandedChatBlock != nil,
                    focusRequest: model.replyFocusRequest,
                    prependAnchor: model.prependAnchor,
                    followsCarPlayVoice: voiceModel?.carPlayConnected == true && voiceModel?.isSessionActive == true,
                    header: chatHeader.jarvisTypeBoundary()
                ))
                .onChange(of: model.isSending) { _, sending in
                    if sending { liveToolsExpanded = true }
                }
                .onChange(of: composerFocused) { _, focused in
                    if focused { keyboardRevision += 1 }
                }
            }
        }
    }

    private func dayDividerLabel(at index: Int) -> String? {
        let rows = model.renderedRows
        guard rows.indices.contains(index), let date = JarvisChatTime.date(rows[index].message.at) else { return nil }
        let previous = index > 0 ? JarvisChatTime.date(rows[index - 1].message.at) : nil
        guard JarvisChatTime.startsDay(date, after: previous) else { return nil }
        return JarvisChatTime.dayLabel(date)
    }

    private func messageBubble(
        text: String,
        role: ConversationRole,
        note: String? = nil,
        messageID: String,
        onTap: (() -> Void)? = nil
    ) -> some View {
        JarvisChatMessageBubble(
            text: text,
            role: role,
            note: note,
            messageID: messageID,
            onTap: onTap
        )
    }

    private var turnStatus: some View {
        let reconnecting = model.isReconnecting || model.isAwaitingSharedSubmission
        return JarvisRowButton(identifier: "chat.turn.status", isCompact: true, action: { liveToolsExpanded.toggle() }) {
            JarvisThemeHStack(spacing: .compact) {
                JarvisLiveIcon(kind: reconnecting ? .connect : (!model.streamingText.isEmpty ? .wave : .think),
                               size: JarvisChatThreadMetrics.metaSize + 2, isAnimated: !model.fixtureMode)
                    .modifier(JarvisToolIconColumn())
                Text(reconnecting ? copy(.thinkingReconnecting) :
                        (model.liveTools.contains(where: { $0.outcome == nil }) ? copy(.turnWorking) :
                            (!model.streamingText.isEmpty ? copy(.turnWriting) : copy(.turnThinking))))
                JarvisIcon(liveToolsExpanded ? .chevronDown : .chevronRight)
                    .accessibilityHidden(true)
            }
            .font(JarvisFont.font(size: JarvisChatThreadMetrics.metaSize))
            .foregroundStyle(design.palette.inkFaint)
            .modifier(JarvisToolRowHeight())
        }
        .accessibilityValue(copy(liveToolsExpanded ? .menuExpanded : .menuCollapsed))
    }

    private var composer: some View {
        VStack(spacing: JarvisChatScreenMetrics.chatComposerSpacing) {
            if let status = screenShareStatus {
                Label(status.text, systemImage: status.symbol)
                    .font(JarvisFont.font(size: JarvisChatThreadMetrics.metaSize))
                    .foregroundStyle(status.isError ? design.palette.critical : design.palette.inkMuted)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .jarvisPadding(.horizontal, .large)
                    .accessibilityAddTraits(.updatesFrequently)
            }
            if let shared = model.sharedDraft, let other = shared.conflict {
                VStack(alignment: .leading) {
                    if let preview = previewedMerge, preview == shared.mergePreview {
                        Text(copy(.sharedDraftMergeTitle))
                        ScrollView {
                            Text(preview.text)
                                .foregroundStyle(JarvisTextTone.secondary.style)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .frame(maxHeight: JarvisChatScreenMetrics.chatMergePreviewMaxHeight)
                        Text(copy(.sharedDraftMergeNote)).foregroundStyle(JarvisTextTone.secondary.style)
                        HStack {
                            JarvisLabelledButton(title: copy(.sharedDraftMergeConfirm), isCompact: true) {
                                shared.merge(preview)
                                previewedMerge = nil
                            }
                            JarvisLabelledButton(title: copy(.sharedDraftMergeBack), isCompact: true) { previewedMerge = nil }
                        }
                    } else {
                        Text(other.text.isEmpty ? "The draft was cleared on another device." : "Draft on your other device")
                        if !other.text.isEmpty { Text(other.text).lineLimit(2).foregroundStyle(JarvisTextTone.secondary.style) }
                        HStack {
                            JarvisLabelledButton(title: "Keep mine", isCompact: true) { shared.choose(useLocal: true) }
                            JarvisLabelledButton(title: "Use other draft", isCompact: true) { shared.choose(useLocal: false) }
                        }
                        if let merge = shared.mergePreview {
                            JarvisLabelledButton(title: copy(.sharedDraftMergePreview), isCompact: true) { previewedMerge = merge }
                        }
                    }
                }
                .font(JarvisFont.font(.bodySmall))
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            if let bannerText = model.composerBannerText {
                JarvisThemeHStack(spacing: .small) {
                    Text(bannerText)
                        .font(JarvisFont.font(size: JarvisChatThreadMetrics.metaSize))
                        .foregroundStyle(model.actionError == nil ? design.palette.inkMuted : design.palette.critical)
                        .accessibilityAddTraits(.isStaticText)
                    Spacer(minLength: 0)
                    if model.canAddKeptRequestToMessage {
                        JarvisLabelledButton(
                            title: copy(.keptRequestAddToMessage),
                            accessibilityTitle: "Add the photo kept apart to a new message"
                        ) { model.addKeptRequestToMessage() }
                    } else if model.keptVoicePressIsNext {
                        if model.keptVoicePressNeedsCheck {
                            JarvisLabelledButton(
                                title: copy(.keptVoiceCheckAction),
                                isDisabled: !model.canCheckKeptVoicePress,
                                accessibilityTitle: "Check whether the message from your call is already in the conversation"
                            ) { model.checkKeptVoicePress() }
                        }
                        JarvisLabelledButton(
                            title: model.keptVoicePressSendAgainTitle,
                            isDisabled: !model.canSendKeptVoicePressAsNew,
                            accessibilityTitle: model.keptVoicePressTargetsEarlierChat
                                ? "Send the message from your call again as a new message to the earlier Chat it was made from"
                                : "Send the message from your call again as a new message here"
                        ) { model.sendKeptVoicePressAsNew() }
                    } else if model.hasRetryCandidate {
                        JarvisLabelledButton(
                            title: model.retryWaitsForRunningTurn ? copy(.retryAfterReply) : "Retry",
                            isDisabled: !model.canRetryFailedTurn,
                            accessibilityTitle: retryAccessibilityTitle
                        ) { model.retryFailedTurn() }
                    }
                    if let shownReply = model.shownReplyMessageID, model.composerDraft.hasMessage {
                        JarvisLabelledButton(
                            title: copy(.steerReply),
                            isDisabled: model.isCancelling,
                            accessibilityTitle: "Steer the reply that is running with this message"
                        ) { model.steerReply(shownTurnMessageID: shownReply) }
                    }
                    if model.actionError != nil || model.turnNotice != nil || model.retryCandidateIsKept {
                        JarvisLabelledButton(
                            title: "Dismiss",
                            isDisabled: isTurnBusy && (model.actionError != nil || model.turnNotice != nil),
                            accessibilityTitle: model.actionError == nil && model.turnNotice == nil
                                ? "Dismiss the message kept apart from your draft"
                                : "Dismiss chat notice"
                        ) {
                            if model.actionError != nil { model.dismissActionError() }
                            else if model.turnNotice != nil { model.dismissTurnNotice() }
                            else { model.dismissKeptRequest() }
                        }
                    }
                }
                .jarvisPadding(.horizontal, .large)
                .accessibilityElement(children: .contain)
                if let preview = model.retryPreview {
                    Text(preview)
                        .font(JarvisFont.font(size: JarvisChatThreadMetrics.metaSize))
                        .foregroundStyle(design.palette.inkMuted)
                        .lineLimit(2)
                        .jarvisPadding(.horizontal, .large)
                        .accessibilityLabel(
                            model.keptVoicePressIsNext
                                ? "Message from your call, not sent again: \(preview)"
                                : "Message Retry sends: \(preview)"
                        )
                }
                attachmentStrip(model.keptRequestAttachments, identifierPrefix: "chat.keptPhoto", removable: false)
            }
            if model.shouldShowNowBar {
                nowBar
            }
            JarvisChatComposerEditor(draft: model.composerDraft) { draft in
                JarvisComposerBar(
                    placeholder: copy(.messagePlaceholder),
                    draft: draft,
                    isFocused: $composerFocused,
                    inputIdentifier: "chat.input",
                    inputHint: model.fixtureTurnUnavailable ? "The fixture supports one sample turn." : "",
                    isInputDisabled: model.fixtureTurnUnavailable,
                    collapsesWhenUnfocused: true,
                    rimState: rimState,
                    isRimAnimated: !model.fixtureMode,
                    waveformLevels: dictation.isListening ? dictation.levels : nil,
                    voice: voiceModel,
                    announcesVoiceStatus: presentedSheet == nil && !navigation.isSidebarOpen,
                    onRestoreVoice: { onNavigate(.voice) },
                    sends: sendRevision,
                    onPasteImage: pasteImageHandler,
                    onSubmit: sendMessage,
                    header: { composerAttachments },
                    leading: { plusMenu },
                    actions: {
                        dictateButton
                        trailingButton
                    }
                )
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat.dock")
    }

    @ViewBuilder
    private var composerAttachments: some View {
        attachmentStrip(model.pendingAttachments, identifierPrefix: "chat.pendingPhoto", removable: true)
    }

    /// The unsent files of the draft (removable) or of a request kept apart (not removable here: Dismiss drops the whole
    /// request), as previews of their own so the two are never taken for each other.
    @ViewBuilder
    private func attachmentStrip(
        _ attachments: [PendingChatAttachment], identifierPrefix: String, removable: Bool
    ) -> some View {
        if !attachments.isEmpty {
            ScrollView(.horizontal) {
                JarvisThemeHStack(spacing: .small) {
                    ForEach(attachments) { attachment in
                        if attachment.contentType.hasPrefix("image/") {
                            JarvisChatPhotoPreview(
                                name: attachment.name,
                                size: JarvisChatScreenMetrics.chatComposerPhotoSize,
                                language: appLanguage,
                                localData: attachment.data
                            )
                            .overlay(alignment: .topTrailing) {
                                if removable { attachmentRemoveButton(attachment) }
                            }
                            .accessibilityIdentifier("\(identifierPrefix).\(attachment.id)")
                        } else {
                            JarvisThemeHStack(spacing: .small) {
                                JarvisIcon(.doc)
                                    .accessibilityHidden(true)
                                Text(attachment.name)
                                    .lineLimit(1)
                                if removable { attachmentRemoveButton(attachment) }
                            }
                            .font(JarvisFont.font(.caption))
                            .jarvisPadding(.small)
                            .jarvisGlassSurface()
                        }
                    }
                }
                .padding(.horizontal, JarvisChatScreenMetrics.chatComposerTextInset)
                .padding(.top, JarvisChatScreenMetrics.chatComposerSpacing / 2)
            }
            .scrollIndicators(.hidden)
        }
    }

    private var rimState: JarvisRimState {
        if isTurnBusy { return .thinking }
        if dictation.isListening { return .listening }
        return model.canSend ? .typing : .idle
    }

    private func attachmentRemoveButton(_ attachment: PendingChatAttachment) -> some View {
        JarvisIconButton(
            title: "\(copy(.photoRemove)) \(attachment.name)",
            systemImage: attachment.contentType.hasPrefix("image/") ? "xmark" : "xmark.circle.fill",
            identifier: "chat.attachment.remove",
            isDisabled: isTurnBusy && model.failedTurn == nil,
            isCompact: attachment.contentType.hasPrefix("image/")
        ) { model.removeAttachment(attachment) }
    }

    private var dictateButton: some View {
        JarvisComposerIconButton(
            title: copy(dictation.buttonTitle),
            systemImage: dictation.buttonImage,
            identifier: "chat.dictate",
            isDisabled: model.fixtureMode || dictation.isTranscribing,
            action: toggleDictation
        )
    }

    private func toggleDictation() {
        model.actionError = nil
        dictation.dictate(client: dictationClient) { transcript, sends in
            if model.composerDraft.value.applyDictation(transcript, sends: sends) { sendMessage() }
        } failed: {
            model.actionError = copy(.dictationUnavailable)
        }
    }

    /// One ring, one slot: Voice while the field is empty, Send once there is text or while dictating, Stop while
    /// Jarvis answers. It is one button whose slot changes, so the icons swap inside the ring instead of a new button
    /// replacing it. Stop stays while a reply runs even with a draft in the field, so Send is never what interrupts or
    /// steers it. Send during dictation waits for the transcript, then sends once like a typed message; if a reply
    /// started meanwhile, that send is held like any other and the transcript stays in the draft.
    private var trailingButton: some View {
        let stops = isTurnBusy
        let sendsAfterDictation = dictation.isSendRequested && !stops
        let slot: JarvisComposerTrailingButton.Slot = stops ? .stop
            : ((model.canSend || dictation.isListening || sendsAfterDictation) ? .send : .voice)
        let sends = slot == .send
        let stopDisabledByFixture = model.fixtureMode && !JarvisChatFeedbackFixtureTransport.isEnabled
        let stopTitle = model.isCancelling
            ? "Cancelling turn"
            : (model.isAwaitingSharedSubmission ? "Reconnecting turn" : "Stop response")
        return JarvisComposerTrailingButton(
            slot: slot,
            title: stops ? stopTitle : copy(sendsAfterDictation ? .sendingDictation : (sends ? .sendMessage : .voiceMode)),
            identifier: stops ? "chat.stop" : (sends ? "chat.send" : "chat.mode"),
            hint: stops ? (stopDisabledByFixture ? "Cancellation is disabled with fixture data." : (model.busyDraftNotice ?? ""))
                : (dictation.isListening ? copy(.sendDictationHint) : (sends ? sendHint : "")),
            isDisabled: sendsAfterDictation
                || (stops && (stopDisabledByFixture || model.isCancelling || !model.canCancel || model.isAwaitingSharedSubmission)),
            isBusy: sendsAfterDictation || (stops && (model.isCancelling || model.isAwaitingSharedSubmission)),
            action: {
                // Read the state at the tap, as the two buttons did before.
                if isTurnBusy {
                    Task { await model.cancel() }
                } else if dictation.isListening || (dictation.isTranscribing && model.canSend) {
                    dictation.finishAndSend()
                } else {
                    dictation.stop()
                    if model.canSend { sendMessage() } else { openVoice() }
                }
            }
        )
    }

    private var plusMenu: some View {
        let attachmentsFull = model.pendingAttachments.count >= ChatAttachmentLimits.maximumCount
        return JarvisComposerPlusMenu(
            title: copy(.plusMenuLabel),
            hint: copy(.plusMenuHint),
            identifier: "chat.plus",
            isDisabled: isTurnBusy,
            copy: copy,
            isScreenSharing: isScreenSharing,
            screenShareDisabled: model.fixtureMode || screenShare.state == .starting,
            videoDisabled: model.fixtureMode,
            attachDisabled: model.fixtureMode || attachmentsFull,
            cameraDisabled: (model.fixtureMode && !usesCameraStub) || attachmentsFull,
            onAction: { action in
                model.endPlusChoice()
                performPlusAction(action)
            }
        )
    }

    private func performPlusAction(_ action: JarvisComposerPlusAction) {
        switch action {
        case .shareScreen:
            deferred {
                if isScreenSharing { stopScreenSharing() } else { openScreenSharePicker() }
            }
        case .video:
            deferred(toggleVideo)
        case .files:
            model.beginPick()
            deferred { fileImporterPresented = true }
        case .photos:
            model.beginPick()
            deferred { photosPickerPresented = true }
        case .camera:
            model.beginPick()
            deferred(openCameraForPhoto)
        }
    }

    private func deferred(_ action: @escaping () -> Void) {
        Task { @MainActor in
            await Task.yield()
            action()
        }
    }

    private var screenShareStatus: (text: String, symbol: String, isError: Bool)? {
        switch screenShare.state {
        case .idle: nil
        case .starting: (copy(.screenShareStarting), "dot.radiowaves.left.and.right", false)
        case .live: (copy(.screenSharingActive), "dot.radiowaves.left.and.right", false)
        case .stopped: nil
        case .failed: (copy(.screenShareFailed), "exclamationmark.triangle", true)
        case .extensionMissing: (copy(.screenShareExtensionMissing), "exclamationmark.triangle", true)
        }
    }

    /// UI tests run in the simulator without a camera; they open the real camera screen from fixture mode.
    private var usesCameraStub: Bool {
#if targetEnvironment(simulator)
        model.fixtureMode && ProcessInfo.processInfo.arguments.contains("--ui-test-camera-sheet")
#else
        false
#endif
    }

    private func openCameraForPhoto() {
        guard !model.fixtureMode || usesCameraStub else { return }
        if isScreenSharing { stopScreenSharing() }
        showsCameraScreen = true
    }

    private func toggleVideo() {
        guard !model.fixtureMode else { return }
        if isScreenSharing { stopScreenSharing() }
        // Live video lives in Voice now; open it with the camera already on.
        openVoice(camera: true)
    }

    private func completeCameraPhoto(_ data: Data) {
        model.addAttachment(
            name: "Photo \(model.nextAttachmentNumber).jpg",
            contentType: "image/jpeg",
            data: data,
            ticket: model.pickedTicket
        )
    }

    private func openScreenSharePicker() {
        guard !model.fixtureMode else { return }
        if screenShare.requestStart(extensionInstalled: VoiceBroadcastExtension.isInstalled) {
            screenSharePickerToken += 1
        }
    }

    private func stopScreenSharing() {
        screenShareBridge.requestStop()
        screenShare.requestStop()
    }

    private func sendMessage() {
        guard model.canSend else { return }
        // While a reply runs nothing is sent, so dictation keeps listening and its words still join the held draft.
        if model.isSending {
            model.send()
            return
        }
        dictation.stop()
        if let source = liveSource {
            guard let shot = screenShareBridge.latestShareFrame() else {
                model.actionError = copy(.screenFrameUnavailable)
                return
            }
            sendRevision += 1
            model.send(visualFrame: PendingVisualFrame(source: source, jpeg: shot.jpeg, share: shot.shareID))
            return
        }
        sendRevision += 1
        model.send()
    }

    /// Words from Home or Search that go out as a message of their own because the composer holds an unsent draft.
    /// Only they carry the live frame; the draft, its attachments and any dictation are left alone.
    private func sendHandoffApart(_ text: String) {
        var frame: PendingVisualFrame?
        if let source = liveSource {
            guard let shot = screenShareBridge.latestShareFrame() else {
                keepHandoffApart(text)
                model.actionError = copy(.screenFrameUnavailable)
                return
            }
            frame = PendingVisualFrame(source: source, jpeg: shot.jpeg, share: shot.shareID)
        }
        sendRevision += 1
        model.sendHandoffApart(text, visualFrame: frame)
    }

    /// Words from Home or Search that arrived while a reply runs, or that could not be sent now, stay a message of
    /// their own for Retry. Nothing is sent and the draft is untouched. A share that is live is carried by its source
    /// only: Retry takes a new frame from it, or says the share is gone, and never sends this stored one.
    private func keepHandoffApart(_ text: String) {
        model.keepHandoffApart(text, visualFrame: carriedFrame)
    }

    /// A share that is live, by its source and by the unique id of the broadcast the owner is looking at. The frame is
    /// replaced by a new one only when a request that carried it starts while that same broadcast is still live, even
    /// after this screen was rebuilt; the id of a share this screen has not seen live is never guessed.
    private var carriedFrame: PendingVisualFrame? {
        liveSource.map {
            PendingVisualFrame(source: $0, jpeg: Data(), share: screenShare.shareID)
        }
    }

    private var retryAccessibilityTitle: String {
        if model.retryWaitsForRunningTurn { return "Send the message that was refused after the reply that is running" }
        if model.retryCandidateIsKept {
            return model.canRetryFailedTurn
                ? "Send the message kept apart from your draft"
                : "Send the message kept apart from your draft, available when the reply ends"
        }
        return model.retryHoldNotice == nil
            ? "Retry the message that failed"
            : "Retry the message that failed, available when the reply ends"
    }

    /// The live input Jarvis is receiving, if any: a screen share. Live video runs in Voice.
    private var liveSource: VoiceScreenSource? {
        isScreenSharing ? .screen : nil
    }

    private func updateLiveStream() {
        if liveSource == .screen {
            model.startLiveStream(source: .screen) { VoiceScreenShareBridge().latestFrame() }
            // startLiveStream clears this, so it is set after it: a request that carried a frame takes a fresh one.
            model.liveFrame = {
                VoiceScreenShareBridge().latestShareFrame().map {
                    PendingVisualFrame(source: .screen, jpeg: $0.jpeg, share: $0.shareID)
                }
            }
        } else {
            model.stopLiveStream()
        }
    }

    private var addAttachmentHint: String {
        if model.fixtureMode { return copy(.attachmentsUnavailable) }
        if model.pendingAttachments.count >= ChatAttachmentLimits.maximumCount {
            return copy(.removeAttachmentHint)
        }
        return ""
    }

    private var sendHint: String {
        if model.fixtureTurnUnavailable { return "The fixture supports one sample turn." }
        if !model.composerDraft.hasMessage, !model.pendingAttachments.isEmpty {
            return "Enter a message to send these attachments."
        }
        return ""
    }

    private var nowBar: some View {
        JarvisLabelledButton(
            title: model.nowTitle,
            systemImage: model.nowFeed?.running.isEmpty == false ? "gearshape.2" : "sparkles",
            trailingSystemImage: "chevron.up",
            identifier: "chat.now",
            isFullWidth: true,
            isLeading: true,
            accessibilityTitle: "Background activity, \(model.nowTitle)"
        ) {
            presentedSheet = .activity(.activity)
            Task { await model.refreshActivity() }
        }
        .background {
            RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
                .fill(design.palette.surface)
                .frame(height: JarvisControlMetrics.controlHeight)
        }
        .jarvisPadding(.horizontal, .large)
    }

    private func timeString(_ value: String) -> String {
        var parser = ISO8601DateFormatter()
        let date = parser.date(from: value) ?? {
            parser.formatOptions.insert(.withFractionalSeconds)
            return parser.date(from: value)
        }()
        guard let date else { return value }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_GB")
        formatter.timeZone = .current
        formatter.dateFormat = "HH:mm"
        return formatter.string(from: date)
    }

    private func importFiles(_ result: Result<[URL], Error>) {
        let ticket = model.pickedTicket
        do {
            let files = try result.get()
            let availableCount = model.attachmentCapacity
            guard files.count <= availableCount else {
                model.actionError = "You can attach up to five files."
                return
            }
            for url in files {
                let hasAccess = url.startAccessingSecurityScopedResource()
                defer {
                    if hasAccess { url.stopAccessingSecurityScopedResource() }
                }
                let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
                guard size > 0, size <= ChatAttachmentLimits.maximumFileBytes else {
                    model.actionError = "Each attachment must be 20 MB or smaller."
                    return
                }
                guard let contentType = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType else {
                    model.actionError = "This file type is not supported."
                    return
                }
                model.addAttachment(
                    name: url.lastPathComponent,
                    contentType: contentType,
                    data: try Data(contentsOf: url, options: .mappedIfSafe),
                    ticket: ticket
                )
            }
        } catch {
            model.actionError = "Jarvis could not read this file."
        }
    }

    private func importPhotos(_ selection: [PhotosPickerItem]) async {
        defer { photoSelection = [] }
        // Read before the first wait: a photo can take long to load, and the choice or session may have moved on by then.
        let ticket = model.pickedTicket
        let availableCount = model.attachmentCapacity
        guard selection.count <= availableCount else {
            model.actionError = "You can attach up to five files."
            return
        }
        for item in selection {
            do {
                guard let data = try await item.loadTransferable(type: Data.self),
                      let jpeg = Self.chatPhotoJPEG(from: data) else {
                    model.actionError = "Jarvis could not read this photo."
                    return
                }
                model.addAttachment(
                    name: "Photo \(model.nextAttachmentNumber).jpg",
                    contentType: "image/jpeg",
                    data: jpeg,
                    ticket: ticket
                )
            } catch {
                model.actionError = "Jarvis could not read this photo."
                return
            }
        }
    }

    private static func chatPhotoJPEG(from data: Data) -> Data? {
        UIImage(data: data)?.jpegData(compressionQuality: JarvisChatScreenMetrics.chatPhotoCompressionQuality)
    }

    /// Only a screen that takes pictures offers Paste for one: not in the fixture and not while a reply runs, when the
    /// plus menu's Photos, Files and Camera are closed as well.
    private var pasteImageHandler: (([NSItemProvider]) -> Void)? {
        guard !model.fixtureMode, !isTurnBusy else { return nil }
        return { pasteImages($0) }
    }

    /// A picture Dan pasted into the message field, after his own Paste. It becomes an unsent preview in the draft, like
    /// a photo from the picker (same encoding, name, count and size rules, removable before Send), and the words and the
    /// cursor stay as they are. A paste into the field is Dan's own edit, as the plus menu is, so it never waits on a
    /// Home choice. The ticket is taken before the picture loads, like a picker's, so a slow one never joins another
    /// conversation or account. Nothing is sent.
    private func pasteImages(_ providers: [NSItemProvider]) {
        model.endPlusChoice()
        model.beginPick()
        let ticket = model.pickedTicket
        let pictures = providers.compactMap { provider in
            Self.pastedImageType(of: provider).map { (provider: provider, type: $0) }
        }
        guard !pictures.isEmpty else {
            model.actionError = "Jarvis could not read this photo."
            return
        }
        guard pictures.count <= model.attachmentCapacity else {
            model.actionError = "You can attach up to five files."
            return
        }
        Task { await importPastedPictures(pictures, ticket: ticket) }
    }

    private func importPastedPictures(_ pictures: [(provider: NSItemProvider, type: String)], ticket: ChatPickTicket?) async {
        for picture in pictures {
            do {
                let data = try await picture.provider.pastedData(ofType: picture.type)
                guard let jpeg = Self.chatPhotoJPEG(from: data) else {
                    model.actionError = "Jarvis could not read this photo."
                    return
                }
                model.addAttachment(
                    name: "Photo \(model.nextAttachmentNumber).jpg",
                    contentType: "image/jpeg",
                    data: jpeg,
                    ticket: ticket
                )
            } catch {
                model.actionError = "Jarvis could not read this photo."
                return
            }
        }
    }

    private static func pastedImageType(of provider: NSItemProvider) -> String? {
        provider.registeredTypeIdentifiers.first { UTType($0)?.conforms(to: .image) == true }
    }
}

private extension NSItemProvider {
    func pastedData(ofType type: String) async throws -> Data {
        try await withCheckedThrowingContinuation { continuation in
            _ = loadDataRepresentation(forTypeIdentifier: type) { data, error in
                if let data {
                    continuation.resume(returning: data)
                } else {
                    continuation.resume(throwing: error ?? CocoaError(.fileReadUnknown))
                }
            }
        }
    }
}

/// One history row in the scrolling transcript. Kept as a concrete `View` instead of wrapping the parent `ForEach`
/// in `AnyView` so `ScrollViewProxy.scrollTo` resolves unmaterialized lazy row IDs while keeping `JarvisChatScreen`'s
/// view type small (#2454).
struct JarvisChatTranscriptRow: View {
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisHiddenHTMLDeliveries) private var hiddenHTMLDeliveries

    let row: RenderedChatRow
    let dayDivider: String?
    let appLanguage: JarvisAppLanguage
    let isSending: Bool
    @Binding var expandedTools: Set<String>
    @Binding var expandedBlockDataIDs: Set<String>
    @Binding var selectedTimestampID: String?
    var canOpenNativeResults = false
    let onExpandBlock: (ChatBlock, ChatNativeResult?) -> Void
    var onOpenNativeResult: (ChatNativeResult) -> Void = { _ in }
    let loadAttachment: (ChatHistoryAttachment) async throws -> Data
    let timeString: (String) -> String

    private func copy(_ key: JarvisChatLocalizationKey) -> String {
        JarvisChatLocalization.string(key, language: appLanguage)
    }

    var body: some View {
        VStack(spacing: theme.spacing.large) {
            if let dayDivider {
                JarvisChatDayDivider(label: dayDivider)
                    .accessibilityIdentifier("chat.day.\(row.id)")
            }
            if !holdsOnlyLiveVisual {
                messageRow
            }
            if !row.unansweredTools.isEmpty && !isSending {
                completedTools(row.unansweredTools, messageID: "unanswered-\(row.id)")
            }
        }
    }

    @ViewBuilder
    private var messageRow: some View {
        let images = row.message.attachments.filter { $0.contentType.hasPrefix("image/") }
        let files = row.message.attachments.filter { !$0.contentType.hasPrefix("image/") }
        let hasText = !row.message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let blocks = row.message.blocks.excluding(hiddenHTMLDeliveries).withoutRepeatedHTMLApps
        let singleResult = blocks.count == 1 && row.message.role != .dan
        let textBesideMenu = singleResult && row.replyTools.isEmpty && hasText
        // A reply with its own Tool activity row carries its time at the end of that row (#2436).
        let timeInTools = !singleResult && !row.replyTools.isEmpty && row.message.role == .jarvis
        VStack(alignment: row.message.role == .dan ? .trailing : .leading, spacing: theme.spacing.small) {
            if hasText && !textBesideMenu {
                messageText
            }
            if !singleResult && !row.replyTools.isEmpty {
                completedTools(row.replyTools, messageID: row.id, time: timeInTools ? row.message.at : nil)
            }
            if !blocks.isEmpty {
                JarvisThemeVStack(alignment: .leading, spacing: .small) {
                    ForEach(blocks) { block in
                        let nativeResult = canOpenNativeResults ? row.message.nativeResult(for: block) : nil
                        JarvisChatBlockView(
                            block: block,
                            language: appLanguage,
                            showsData: Binding(
                                get: { expandedBlockDataIDs.contains(block.id) },
                                set: { isOpen in
                                    if isOpen { expandedBlockDataIDs.insert(block.id) }
                                    else { expandedBlockDataIDs.remove(block.id) }
                                }
                            ),
                            hasLead: singleResult && (hasText || !row.replyTools.isEmpty),
                            leadIsTitle: singleResult && row.message.text.trimmingCharacters(in: .whitespacesAndNewlines)
                                .localizedCaseInsensitiveCompare(block.title) == .orderedSame,
                            nativeResult: nativeResult,
                            onOpenNativeResult: canOpenNativeResults ? onOpenNativeResult : nil,
                            toggleWindow: { onExpandBlock(block, nativeResult) }
                        ) {
                            if !row.replyTools.isEmpty { completedTools(row.replyTools, messageID: row.id) }
                            else if textBesideMenu { messageText }
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            if !row.message.attachments.isEmpty {
                VStack(alignment: row.message.role == .dan ? .trailing : .leading,
                       spacing: theme.spacing.small) {
                    ForEach(images, id: \.id) { attachment in
                        JarvisChatPhotoPreview(
                            name: attachment.name,
                            size: JarvisChatScreenMetrics.chatMessagePhotoSize,
                            language: appLanguage,
                            loadData: {
                                if let preview = row.message.previewData[attachment.id] { return preview }
                                return try await loadAttachment(attachment)
                            }
                        )
                        .accessibilityIdentifier("chat.attachment.\(attachment.id)")
                    }
                    if !files.isEmpty {
                        JarvisThemeHStack(spacing: .small) {
                            ForEach(files, id: \.id) { attachment in
                                Label(attachment.name, systemImage: "doc")
                                    .font(JarvisFont.font(.caption))
                                    .lineLimit(1)
                                    .accessibilityLabel(attachment.name)
                            }
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: row.message.role == .dan ? .trailing : .leading)
            }
            if !timeInTools && (row.message.role == .jarvis || selectedTimestampID == row.id) {
                messageTime(row.message.at, messageID: row.id)
                    .frame(maxWidth: .infinity, alignment: row.message.role == .dan ? .trailing : .leading)
            }
        }
        .frame(maxWidth: .infinity, alignment: row.message.role == .dan ? .trailing : .leading)
    }

    /// A message that held only the live Voice visual leaves nothing to draw while that visual is on screen.
    private var holdsOnlyLiveVisual: Bool {
        return !row.message.blocks.isEmpty && row.message.blocks.excluding(hiddenHTMLDeliveries).isEmpty
            && row.message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && row.message.attachments.isEmpty && row.replyTools.isEmpty
    }

    private var messageText: some View {
        JarvisChatMessageBubble(
            text: row.message.text,
            role: row.message.role,
            note: row.message.interrupted ? copy(.turnPartial) : nil,
            messageID: row.message.id,
            onTap: { toggleTimestamp(row.id) }
        )
        .accessibilityAction(named: copy(.turnShowTime)) { toggleTimestamp(row.id) }
    }

    private func toggleTimestamp(_ id: String) {
        selectedTimestampID = selectedTimestampID == id ? nil : id
    }

    private func messageTime(_ at: String, messageID: String) -> some View {
        JarvisChatMeta(text: timeString(at))
            .accessibilityLabel("Message time, \(timeString(at))")
            .accessibilityIdentifier("chat.timestamp.\(messageID)")
    }

    /// The Tool activity row of a reply. With `time` the reply's time sits at the end of the same row, on its
    /// baseline, and the expanded list opens below the row, so the time never moves.
    private func completedTools(_ tools: [ChatHistoryToolCall], messageID: String, time: String? = nil) -> some View {
        let expanded = expandedTools.contains(messageID)
        // The header is a tool row too: the same height, icon column and gap as the rows it opens (#2436).
        return JarvisThemeVStack(alignment: .leading, spacing: .compact) {
            HStack(alignment: .center, spacing: theme.spacing.small) {
                JarvisRowButton(identifier: "chat.tools.\(messageID)", isCompact: true, action: {
                    if expanded { expandedTools.remove(messageID) } else { expandedTools.insert(messageID) }
                }) {
                    JarvisThemeHStack(spacing: .compact) {
                        JarvisIcon(.wrenchAndScrewdriver)
                            .modifier(JarvisToolIconColumn())
                        Text(copy(.toolActivity))
                        JarvisIcon(expanded ? .chevronDown : .chevronRight)
                            .accessibilityHidden(true)
                    }
                    .font(JarvisFont.font(size: JarvisChatThreadMetrics.metaSize))
                    .foregroundStyle(design.palette.inkFaint)
                    .modifier(JarvisToolRowHeight())
                }
                .accessibilityValue(copy(expanded ? .menuExpanded : .menuCollapsed))
                if let time {
                    Spacer(minLength: theme.spacing.small)
                    messageTime(time, messageID: messageID)
                }
            }
            if expanded {
                JarvisChatToolActivityList(groups: ChatToolActivityGroup.grouping(tools),
                                          language: appLanguage, identifierPrefix: "chat.\(messageID)")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct JarvisChatMessageBubble: View {
    @Environment(\.jarvisDesign) private var design

    let text: String
    let role: ConversationRole
    var note: String? = nil
    let messageID: String
    var onTap: (() -> Void)? = nil

    var body: some View {
        let isUser = role == .dan
        let content = JarvisThemeVStack(alignment: .leading, spacing: .small) {
            JarvisThemeHStack(alignment: .center, spacing: .small) {
                JarvisSelectableReply(
                    text: text,
                    identifier: "chat.reply.\(messageID)",
                    rendersMarkdown: role == .jarvis,
                    onTap: onTap
                )
                .font(JarvisFont.font(size: JarvisChatThreadMetrics.bodySize))
                .foregroundStyle(design.palette.ink)
                .textSelection(.enabled)
                .frame(maxWidth: isUser ? nil : .infinity, alignment: .leading)
            }
            if let note {
                Text(note)
                    .font(JarvisFont.font(size: JarvisChatThreadMetrics.metaSize))
                    .foregroundStyle(design.palette.inkFaint)
            }
        }
        Group {
            if isUser {
                JarvisChatUserBubble { content }
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel("You: \(text)")
                    .accessibilityIdentifier("chat.message.user")
            } else {
                content
                    .frame(maxWidth: JarvisChatScreenMetrics.chatMessageMaximumWidth, alignment: .leading)
                    .accessibilityElement(children: .contain)
            }
        }
        .frame(maxWidth: .infinity, alignment: isUser ? .trailing : .leading)
    }
}

#Preview {
    NavigationStack {
        JarvisChatScreen(
            client: try? JarvisFixtureScenario.makeClient(),
            fixtureMode: true,
            onNavigate: { _ in }
        )
    }
    .environmentObject(JarvisNavigationModel())
}


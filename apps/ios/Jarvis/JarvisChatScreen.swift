import AVFoundation
import Foundation
import JarvisCore
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers
import UIKit

private enum JarvisChatScreenMetrics {
    static let chatUserBubbleBorderOpacity: Double = 0.34
    static let chatUserBubbleBorderWidth: CGFloat = 1
    static let chatSheetCornerRadius: CGFloat = 28
    static let chatGlassOpacity: CGFloat = 0.16
    static let chatMessageAnimationDuration: Double = 0.18
    static let chatBubbleVerticalInset: CGFloat = 4
    static let chatComposerPhotoSize: CGFloat = 76
    static let chatMessagePhotoSize: CGFloat = 220
    static let chatVideoTileWidth: CGFloat = 156
    static let chatVideoTileHeight: CGFloat = 208
    static let chatPhotoCompressionQuality: CGFloat = 0.88
}

/// One area for approvals, background work and notifications.
enum ActivitySheetKind: String, Identifiable {
    case activity

    var id: String { rawValue }
}

private enum ChatSheet: Identifiable {
    case activity(ActivitySheetKind)
    case camera
    case runtimeTest

    var id: String {
        switch self {
        case .activity(let kind): "activity-\(kind.id)"
        case .camera: "camera"
        case .runtimeTest: "runtimeTest"
        }
    }
}

/// Compute the draft-dependent controls inside this view, not inside the transcript's parent.
private struct JarvisChatComposerEditor<Content: View>: View {
    @Bindable var draft: ChatComposerDraft
    @ViewBuilder let content: (Binding<ComposerDraft>) -> Content

    var body: some View { content($draft.value) }
}

struct JarvisChatScreen: View {
    @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.jarvisReduceTransparencyPreview) private var previewReduceTransparency
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var model: JarvisChatModel
    @State private var presentedSheet: ChatSheet?
    @State private var expandedChatBlock: ChatBlock?
    @State private var pendingActivityTaskID: String?
    @StateObject private var dictation = ChatDictation()
    @State private var fileImporterPresented = false
    @State private var photosPickerPresented = false
    @State private var cameraCapture: VoiceCameraCapture?
    @State private var placeholderCamera = VoiceCameraCapture()
    @State private var isVideoEnabled = false
    @State private var stopCameraAfterPhoto = false
    @State private var isCapturingPhoto = false
    @State private var isPreparingCamera = false
    @State private var cameraPreparationID = UUID()
    @State private var photoCaptureID = UUID()
    @State private var screenShare = ScreenShareSession()
    private var isScreenSharing: Bool { screenShare.state == .live }
    @State private var screenSharePickerToken = 0
    @State private var photoSelection: [PhotosPickerItem] = []
    @State private var composerFocused = false
    private let initialActivitySheet: ActivitySheetKind?
    private let notificationContextError: String?
    private let replyTarget: JarvisReplyNotificationTarget?
    private let onReplyTargetOpened: (() -> Void)?
    private let voiceModel: VoiceScreenModel?
    let onNavigate: (JarvisDestination) -> Void
    @Binding private var handoff: JarvisChatHandoff?
    @EnvironmentObject private var navigation: JarvisNavigationModel
    private var onBackToToday: (() -> Void)? {
        navigation.cameFromToday ? { navigation.navigate(to: .today) } : nil
    }
    private let runtimeTestClient: JarvisChatClient?
    private let dictationClient: JarvisClient?
    private let screenShareBridge = VoiceScreenShareBridge()
    @State private var expandedTools = Set<String>()
    @State private var selectedTimestampID: String?
    @State private var sendRevision = 0
    @State private var keyboardRevision = 0
    @State private var liveToolsExpanded = true
    @State private var reportedReplyTarget: JarvisReplyNotificationTarget?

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
        onReplyTargetOpened: (() -> Void)? = nil,
        handoff: Binding<JarvisChatHandoff?> = .constant(nil),
        onNavigate: @escaping (JarvisDestination) -> Void
    ) {
        let chatModel = JarvisChatModel(
            client: client,
            fixtureMode: fixtureMode,
            startupError: startupError,
            replyTarget: replyTarget
        )
        _model = StateObject(wrappedValue: chatModel)
        runtimeTestClient = client.map { JarvisChatClient(client: $0) }
        dictationClient = client
        self.initialActivitySheet = fixtureMode ? initialActivitySheet : nil
        self.notificationContextError = notificationContextError
        self.replyTarget = replyTarget
        self.onReplyTargetOpened = onReplyTargetOpened
        self.voiceModel = voiceModel
        self.onNavigate = onNavigate
        _handoff = handoff
    }

    private var appLanguage: JarvisAppLanguage {
        .default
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

    private var layout: some View {
        conversation
        .safeAreaInset(edge: .bottom, spacing: 0) {
            composer
        }
        .overlay(alignment: .topTrailing) {
            videoTile
        }
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let onBackToToday {
                ToolbarItem(placement: .topBarLeading) {
                    JarvisIconButton(
                        title: JarvisTodayLocalization.string(.backToToday, language: appLanguage),
                        systemImage: "house",
                        identifier: "chat.backToToday",
                        action: onBackToToday
                    )
                }
                .sharedBackgroundVisibility(.hidden)
            }
            ToolbarItem(placement: .topBarTrailing) {
                JarvisIconButton(
                    title: displayedNeedsYouCount > 0 ? "Needs you, \(displayedNeedsYouCount)" : "Needs you",
                    systemImage: "bell",
                    identifier: "chat.notifications",
                    badge: displayedNeedsYouCount
                ) {
                    presentedSheet = .activity(.activity)
                }
            }
            .sharedBackgroundVisibility(.hidden)
            ToolbarSpacer(.fixed, placement: .topBarTrailing)
            ToolbarItem(placement: .topBarTrailing) {
                JarvisSidebarMenuButton(language: appLanguage)
            }
            .sharedBackgroundVisibility(.hidden)
        }
        .onChange(of: notificationContextError, initial: true) { _, error in
            if let error { model.actionError = error }
        }
        .task(id: handoff?.action != nil || model.isReadyForHandoff ? handoff?.id : nil) {
            // Observe the root-owned action directly, even when navigation renders
            // Chat before its parent refreshes. Readiness replaces the old 10s poll.
            guard !Task.isCancelled, let pending = handoff,
                  pending.action != nil || model.isReadyForHandoff else { return }
            if let photo = pending.mealPhoto {
                model.addAttachment(name: "Meal.jpg", contentType: "image/jpeg", data: photo)
                composerFocused = true
                handoff = nil
                return
            }
            model.composerDraft.value.replace(with: pending.text)
            if let action = pending.action {
                composerFocused = true
                performPlusAction(action)
            } else {
                guard model.canSend else { return }
                sendMessage()
            }
            if handoff?.id == pending.id { handoff = nil }
        }
        .task {
            await model.load()
            await model.resumeIfSuspended()
            reportReplyTargetOpenedIfNeeded()
            if let initialActivitySheet {
                presentedSheet = .activity(initialActivitySheet)
            }
#if targetEnvironment(simulator)
            // Simulator captures only: `--screenshot-chat-keyboard` opens the keyboard to show the latest message above it.
            if ProcessInfo.processInfo.arguments.contains("--screenshot-chat-keyboard") {
                try? await Task.sleep(for: .seconds(2))
                composerFocused = true
            }
#endif
            await model.watchActivity()
        }
        .onChange(of: replyTarget) { _, target in
            guard let target else { return }
            Task {
                if await model.openReplyTarget(target) {
                    reportReplyTargetOpenedIfNeeded()
                }
            }
        }
    }

    private var attachmentPickers: some View {
        layout
        .fileImporter(
            isPresented: $fileImporterPresented,
            allowedContentTypes: [.item],
            allowsMultipleSelection: true,
            onCompletion: importFiles
        )
        .photosPicker(
            isPresented: $photosPickerPresented,
            selection: $photoSelection,
            maxSelectionCount: max(1, ChatAttachmentLimits.maximumCount - model.pendingAttachments.count),
            matching: .images
        )
        .onChange(of: photoSelection) { _, selection in
            guard !selection.isEmpty else { return }
            Task { await importPhotos(selection) }
        }
        .sheet(item: $presentedSheet, onDismiss: activitySheetDismissed) { sheet in
            switch sheet {
            case .activity(let kind):
                JarvisActivitySheet(model: model, kind: kind) { taskID in
                    pendingActivityTaskID = taskID
                    presentedSheet = nil
                }
                    .jarvisSheetChrome(detents: [.medium, .large], dragIndicator: .visible)
                    .presentationCornerRadius(JarvisChatScreenMetrics.chatSheetCornerRadius)
            case .runtimeTest:
                JarvisRuntimeTestSheet(client: runtimeTestClient, appLanguage: appLanguage, fixtureMode: model.fixtureMode)
                    .jarvisSheetChrome(detents: [.large], dragIndicator: .visible)
                    .presentationCornerRadius(JarvisChatScreenMetrics.chatSheetCornerRadius)
            case .camera:
                // Always built, so the shutter and lens buttons exist even without a capture device.
                JarvisChatCameraSheet(
                    camera: cameraCapture ?? placeholderCamera,
                    language: appLanguage,
                    copyText: copy,
                    closeTitle: copy(.close),
                    takePhotoTitle: copy(.takePhoto),
                    takingPhotoTitle: copy(.takingPhoto),
                    isCapturingPhoto: isCapturingPhoto,
                    onCapture: captureCameraPhoto,
                    onCancel: cancelCameraPhoto
                )
                .jarvisSheetChrome(detents: [.large], dragIndicator: .visible)
                .presentationCornerRadius(JarvisChatScreenMetrics.chatSheetCornerRadius)
            }
        }
        .onChange(of: scenePhase) { _, phase in
            guard phase != .active else {
                model.warmPiIfNeeded()
                Task { await model.resume() }
                return
            }
            if phase == .background { model.suspendObservation() }
            stopVideo()
        }
    }

    var body: some View {
        attachmentPickers
        .fullScreenCover(item: $expandedChatBlock) { block in
            JarvisChatBlockView(
                block: block, language: appLanguage, showsData: .constant(false), hasLead: false,
                leadIsTitle: false, isExpanded: true, toggleWindow: { expandedChatBlock = nil }
            ) { EmptyView() }
        }
        .jarvisAmbientBackground(transparentNavigationBar: true, stage: JarvisNeuralStage(activity: orbActivity))
        .onAppear {
            model.warmPiIfNeeded()
        }
        .onChange(of: liveSource) { _, _ in updateLiveStream() }
        .task(id: scenePhase) {
            if scenePhase == .active { await model.sharedDraft?.follow() }
        }
        .task(id: scenePhase) {
            guard scenePhase != .background else { return }
            while !Task.isCancelled {
                let previous = screenShare
                let sharing = await screenShareBridge.readHeartbeat()
                guard !Task.isCancelled else { return }
                // A start or stop during the file read takes precedence over the older observation.
                if screenShare == previous {
                    var updated = previous
                    updated.observe(isSharing: sharing)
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
            .frame(width: 1, height: 1)
            .opacity(0.01)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
        .onDisappear {
            guard expandedChatBlock == nil else { return }
            dictation.stop()
            model.suspendObservation()
            model.stopLiveStream()
            stopVideo()
            if isScreenSharing { stopScreenSharing() }
        }
        .jarvisAnimation(
            reduceMotion ? nil : .easeOut(duration: JarvisChatScreenMetrics.chatMessageAnimationDuration),
            value: model.messages.count
        )
    }

    /// What the chat's living orb shows: Jarvis working, using a tool or writing; the microphone only while dictating.
    private var orbActivity: JarvisOrbActivity {
#if targetEnvironment(simulator)
        // Simulator captures only: `--screenshot-chat-state=listening|thinking|tool|speaking` shows a state without a turn.
        if let argument = ProcessInfo.processInfo.arguments.first(where: { $0.hasPrefix("--screenshot-chat-state=") }) {
            switch String(argument.dropFirst("--screenshot-chat-state=".count)) {
            case "listening": return .listening
            case "thinking": return .thinking
            case "tool": return .tool
            case "speaking": return .speaking
            default: break
            }
        }
#endif
        if dictation.isListening { return .listening }
        if model.isReconnecting { return .reconnecting }
        guard model.isSending else { return .calm }
        if model.liveTools.contains(where: { $0.outcome == nil }) { return .tool }
        return model.streamingText.isEmpty ? .thinking : .speaking
    }

    private func activitySheetDismissed() {
        guard let taskID = pendingActivityTaskID else { return }
        pendingActivityTaskID = nil
        navigation.openFactoryTask(taskID)
    }

    private func reportReplyTargetOpenedIfNeeded() {
        guard let replyTarget,
              replyTarget.messageID == model.replyTargetMessageID,
              reportedReplyTarget != replyTarget else {
            return
        }
        reportedReplyTarget = replyTarget
        onReplyTargetOpened?()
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
                ) { Task { await model.retryHistory() } }
                )
            )
        } else {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(spacing: JarvisDesignTokens.chatMessageSpacing) {
                        if let error = model.historyError {
                            HStack {
                                Text(error)
                                    .font(.footnote)
                                    .foregroundStyle(JarvisStatusRole.failure.color)
                                Spacer()
                                JarvisLabelledButton(
                                    title: "Retry",
                                    isDisabled: model.fixtureMode,
                                    hint: model.fixtureMode ? "Retry is unavailable with fixture data." : ""
                                ) { Task { await model.retryHistory() } }
                            }
                        }
                        if model.hasOlderMessages {
                            JarvisLabelledButton(
                                title: "Load earlier messages",
                                isBusy: model.isLoadingOlder
                            ) {
                                Task { await model.loadOlder() }
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.bottom, JarvisDesignTokens.chatVerticalInset)
                        }
                        ForEach(model.renderedRows) { row in
                            messageRow(row)
                                .id(row.message.id)
                            if !row.unansweredTools.isEmpty && !model.isSending {
                                completedTools(row.unansweredTools, messageID: "unanswered-\(row.id)")
                            }
                        }
                        if model.isSending || !model.streamingText.isEmpty || model.acknowledgment != nil || !model.progressUpdates.isEmpty {
                            VStack(alignment: .leading, spacing: JarvisDesignTokens.chatMessageSpacing) {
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
                                if model.isSending { turnStatus }
                                if model.isSending && liveToolsExpanded && !model.liveTools.isEmpty {
                                    JarvisChatToolActivityList(groups: ChatToolActivityGroup.grouping(model.liveTools),
                                                              language: appLanguage, identifierPrefix: "chat.live")
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    // Keep the container identifier from replacing individual tool identifiers.
                                    .accessibilityElement(children: .contain)
                                    .accessibilityIdentifier("chat.tools.live")
                                }
                            }
                        }
                    }
                    .padding(.horizontal, JarvisDesignTokens.chatHorizontalInset)
                    .padding(.vertical, JarvisDesignTokens.chatVerticalInset)
                }
                .accessibilityIdentifier("chat.transcript")
                .scrollDismissesKeyboard(.interactively)
                .scrollEdgeEffectHidden()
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
                    sendRevision: sendRevision,
                    keyboardRevision: keyboardRevision,
                    jumpToLatestTitle: JarvisChatLocalization.string(.jumpToLatest, language: appLanguage),
                    windowIsExpanded: expandedChatBlock != nil,
                    focusMessageID: model.replyTargetMessageID,
                    followsCarPlayVoice: voiceModel?.carPlayConnected == true && voiceModel?.isSessionActive == true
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

    @ViewBuilder
    private func messageRow(_ row: RenderedChatRow) -> some View {
        let images = row.message.attachments.filter { $0.contentType.hasPrefix("image/") }
        let files = row.message.attachments.filter { !$0.contentType.hasPrefix("image/") }
        let hasText = !row.message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let singleResult = row.message.blocks.count == 1 && row.message.role != .dan
        let textBesideMenu = singleResult && row.replyTools.isEmpty && hasText
        VStack(alignment: row.message.role == .dan ? .trailing : .leading, spacing: JarvisDesignTokens.chatMessageDetailSpacing) {
            if selectedTimestampID == row.id {
                Text(timeString(row.message.at))
                    .font(.caption2)
                    .foregroundStyle(JarvisTextTone.secondary.style)
                    .frame(maxWidth: .infinity, alignment: row.message.role == .dan ? .trailing : .leading)
                    .accessibilityLabel("Message time, \(timeString(row.message.at))")
                    .accessibilityIdentifier("chat.timestamp.\(row.id)")
            }
            if hasText && !textBesideMenu {
                messageText(row)
            }
            if !singleResult && !row.replyTools.isEmpty { completedTools(row.replyTools, messageID: row.id) }
            if !row.message.blocks.isEmpty {
                VStack(alignment: .leading, spacing: JarvisDesignTokens.chatMessageSpacing) {
                    ForEach(row.message.blocks) { block in
                        JarvisChatBlockView(
                            block: block,
                            language: appLanguage,
                            showsData: Binding(
                                get: { model.expandedBlockDataIDs.contains(block.id) },
                                set: { isOpen in
                                    if isOpen { model.expandedBlockDataIDs.insert(block.id) }
                                    else { model.expandedBlockDataIDs.remove(block.id) }
                                }
                            ),
                            hasLead: singleResult && (hasText || !row.replyTools.isEmpty),
                            leadIsTitle: singleResult && row.message.text.trimmingCharacters(in: .whitespacesAndNewlines)
                                .localizedCaseInsensitiveCompare(block.title) == .orderedSame,
                            toggleWindow: { expandedChatBlock = block }
                        ) {
                            if !row.replyTools.isEmpty { completedTools(row.replyTools, messageID: row.id) }
                            else if textBesideMenu { messageText(row) }
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            if !row.message.attachments.isEmpty {
                VStack(alignment: row.message.role == .dan ? .trailing : .leading,
                       spacing: JarvisDesignTokens.chatMessageSpacing) {
                    ForEach(images, id: \.id) { attachment in
                        JarvisChatPhotoPreview(
                            name: attachment.name,
                            size: JarvisChatScreenMetrics.chatMessagePhotoSize,
                            language: appLanguage,
                            loadData: {
                                if let preview = row.message.previewData[attachment.id] { return preview }
                                return try await model.attachmentImageData(attachment)
                            }
                        )
                        .accessibilityIdentifier("chat.attachment.\(attachment.id)")
                    }
                    if !files.isEmpty {
                        HStack(spacing: JarvisDesignTokens.chatMessageSpacing) {
                            ForEach(files, id: \.id) { attachment in
                                Label(attachment.name, systemImage: "doc")
                                    .font(.caption)
                                    .lineLimit(1)
                                    .accessibilityLabel(attachment.name)
                            }
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: row.message.role == .dan ? .trailing : .leading)
            }
        }
        .frame(maxWidth: .infinity, alignment: row.message.role == .dan ? .trailing : .leading)
    }

    private func messageText(_ row: RenderedChatRow) -> some View {
        messageBubble(text: row.message.text, role: row.message.role,
                      note: row.message.interrupted ? copy(.turnPartial) : nil,
                      messageID: row.message.id, onTap: { toggleTimestamp(row.id) })
            .accessibilityAction(named: copy(.turnShowTime)) { toggleTimestamp(row.id) }
    }

    private func toggleTimestamp(_ id: String) {
        selectedTimestampID = selectedTimestampID == id ? nil : id
    }

    private func completedTools(_ tools: [ChatHistoryToolCall], messageID: String) -> some View {
        let expanded = expandedTools.contains(messageID)
        return VStack(alignment: .leading, spacing: JarvisDesignTokens.chatMessageSpacing) {
            JarvisRowButton(identifier: "chat.tools.\(messageID)", action: {
                if expanded { expandedTools.remove(messageID) } else { expandedTools.insert(messageID) }
            }) {
                HStack(spacing: JarvisDesignTokens.chatMessageSpacing) {
                    JarvisIcon(.wrenchAndScrewdriver)
                    Text(copy(.toolActivity))
                    JarvisIcon(expanded ? .chevronDown : .chevronRight)
                        .accessibilityHidden(true)
                }
                .font(.caption)
                .foregroundStyle(JarvisTextTone.secondary.style)
            }
            .accessibilityValue(copy(expanded ? .menuExpanded : .menuCollapsed))
            if expanded {
                JarvisChatToolActivityList(groups: ChatToolActivityGroup.grouping(tools),
                                          language: appLanguage, identifierPrefix: "chat.\(messageID)")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func messageBubble(
        text: String,
        role: ConversationRole,
        note: String? = nil,
        messageID: String,
        onTap: (() -> Void)? = nil
    ) -> some View {
        let isUser = role == .dan
        let userBubbleShape = RoundedRectangle(
            cornerRadius: theme.radius.surface,
            style: .continuous
        )
        let content = VStack(alignment: .leading, spacing: JarvisDesignTokens.chatMessageSpacing) {
            HStack(alignment: .center, spacing: JarvisDesignTokens.chatMessageSpacing) {
                messageText(text, role: role, messageID: messageID, onTap: onTap)
                    .font(.body)
                    .foregroundStyle(JarvisTextTone.primary.style)
                    .textSelection(.enabled)
                    .frame(maxWidth: isUser ? nil : .infinity, alignment: .leading)
            }
            if let note {
                Text(note)
                    .font(.caption)
                    .foregroundStyle(JarvisTextTone.secondary.style)
            }
        }
        return Group {
            if isUser {
                content
                    .padding(JarvisDesignTokens.chatGlassInset)
                    .fixedSize(horizontal: false, vertical: true)
                    .background {
                        if reduceTransparency || previewReduceTransparency {
                            userBubbleShape
                                .fill(Color(uiColor: .secondarySystemGroupedBackground))
                        }
                    }
                    .jarvisGlassSurface(
                        in: userBubbleShape,
                        tint: JarvisPalette.shared.primaryColor.opacity(JarvisChatScreenMetrics.chatGlassOpacity)
                    )
                    .overlay {
                        userBubbleShape.strokeBorder(
                            JarvisPalette.shared.primaryColor.opacity(
                                JarvisChatScreenMetrics.chatUserBubbleBorderOpacity
                            ),
                            lineWidth: JarvisChatScreenMetrics.chatUserBubbleBorderWidth
                        )
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel("You: \(text)")
                    .accessibilityIdentifier("chat.message.user")
                    .frame(maxWidth: JarvisDesignTokens.chatMessageMaximumWidth, alignment: .trailing)
            } else {
                content
                    .frame(maxWidth: JarvisDesignTokens.chatMessageMaximumWidth, alignment: .leading)
                    .accessibilityElement(children: .contain)
            }
        }
        .frame(maxWidth: .infinity, alignment: isUser ? .trailing : .leading)
        .padding(.vertical, JarvisChatScreenMetrics.chatBubbleVerticalInset)
    }

    private func messageText(_ text: String, role: ConversationRole, messageID: String, onTap: (() -> Void)?) -> some View {
        JarvisSelectableReply(text: text, identifier: "chat.reply.\(messageID)",
                              rendersMarkdown: role == .jarvis, onTap: onTap)
    }

    private var turnStatus: some View {
        JarvisRowButton(identifier: "chat.turn.status", action: { liveToolsExpanded.toggle() }) {
            HStack(spacing: JarvisDesignTokens.chatMessageDetailSpacing) {
                Text(model.isReconnecting ? copy(.thinkingReconnecting) :
                        (model.liveTools.contains(where: { $0.outcome == nil }) ? copy(.turnWorking) :
                            (!model.streamingText.isEmpty ? copy(.turnWriting) : copy(.turnThinking))))
                JarvisIcon(liveToolsExpanded ? .chevronDown : .chevronRight)
                    .accessibilityHidden(true)
            }
            .font(.footnote)
            .foregroundStyle(JarvisTextTone.secondary.style)
        }
        .accessibilityValue(copy(liveToolsExpanded ? .menuExpanded : .menuCollapsed))
    }

    private var composer: some View {
        VStack(spacing: JarvisDesignTokens.chatComposerSpacing) {
            if let status = screenShareStatus {
                Label(status.text, systemImage: status.symbol)
                    .font(.footnote)
                    .foregroundStyle(status.isError ? JarvisStatusRole.failure.color : Color.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, JarvisDesignTokens.chatHorizontalInset)
                    .accessibilityAddTraits(.updatesFrequently)
            }
            if let shared = model.sharedDraft, let other = shared.conflict {
                VStack(alignment: .leading) {
                    Text(other.text.isEmpty ? "The draft was cleared on another device." : "Draft on your other device")
                    if !other.text.isEmpty { Text(other.text).lineLimit(2).foregroundStyle(JarvisTextTone.secondary.style) }
                    HStack {
                        JarvisLabelledButton(title: "Keep mine", isCompact: true) { shared.choose(useLocal: true) }
                        JarvisLabelledButton(title: "Use other draft", isCompact: true) { shared.choose(useLocal: false) }
                    }
                }
                .font(.footnote)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            if let feedback = model.actionError ?? model.turnNotice {
                HStack(spacing: JarvisDesignTokens.chatMessageSpacing) {
                    Text(feedback)
                        .font(.footnote)
                        .foregroundStyle(model.actionError == nil ? Color.secondary : JarvisStatusRole.failure.color)
                        .accessibilityAddTraits(.isStaticText)
                    Spacer(minLength: 0)
                    if model.actionError != nil && model.failedTurn != nil {
                        JarvisLabelledButton(
                            title: "Retry",
                            isDisabled: model.isSending,
                            accessibilityTitle: "Retry the message that failed"
                        ) { model.retryFailedTurn() }
                    }
                    JarvisLabelledButton(
                        title: "Dismiss",
                        isDisabled: model.isSending,
                        accessibilityTitle: "Dismiss chat notice"
                    ) {
                        if model.actionError != nil { model.actionError = nil }
                        else { model.dismissTurnNotice() }
                    }
                }
                .padding(.horizontal, JarvisDesignTokens.chatHorizontalInset)
                .accessibilityElement(children: .contain)
            }
            if let voiceModel {
                VoiceMiniBar(model: voiceModel, announcesStatus: presentedSheet == nil && !navigation.isSidebarOpen) {
                    onNavigate(.voice)
                }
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
        if !model.pendingAttachments.isEmpty {
            ScrollView(.horizontal) {
                HStack(spacing: JarvisDesignTokens.chatMessageSpacing) {
                    ForEach(model.pendingAttachments) { attachment in
                        if attachment.contentType.hasPrefix("image/") {
                            JarvisChatPhotoPreview(
                                name: attachment.name,
                                size: JarvisChatScreenMetrics.chatComposerPhotoSize,
                                language: appLanguage,
                                localData: attachment.data
                            )
                            .overlay(alignment: .topTrailing) {
                                attachmentRemoveButton(attachment)
                            }
                            .accessibilityIdentifier("chat.pendingPhoto.\(attachment.id)")
                        } else {
                            HStack(spacing: JarvisDesignTokens.chatMessageSpacing) {
                                JarvisIcon(.doc)
                                    .accessibilityHidden(true)
                                Text(attachment.name)
                                    .lineLimit(1)
                                attachmentRemoveButton(attachment)
                            }
                            .font(.caption)
                            .padding(JarvisDesignTokens.chatMessageSpacing)
                            .jarvisGlassSurface()
                        }
                    }
                }
                .padding(.horizontal, JarvisDesignTokens.chatComposerTextInset)
                .padding(.top, JarvisDesignTokens.chatComposerSpacing / 2)
            }
            .scrollIndicators(.hidden)
        }
    }

    private var rimState: JarvisRimState {
        if model.isSending { return .thinking }
        if dictation.isListening { return .listening }
        return model.canSend ? .typing : .idle
    }

    private func attachmentRemoveButton(_ attachment: PendingChatAttachment) -> some View {
        JarvisIconButton(
            title: "\(copy(.photoRemove)) \(attachment.name)",
            systemImage: attachment.contentType.hasPrefix("image/") ? "xmark" : "xmark.circle.fill",
            identifier: "chat.attachment.remove",
            isDisabled: model.isSending,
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
        dictation.toggle(client: dictationClient) {
            model.composerDraft.value.appendDictation($0)
        } failed: {
            model.actionError = copy(.dictationUnavailable)
        }
    }

    /// One slot, one size: Voice while the field is empty, Send once there is text, Stop while Jarvis answers.
    @ViewBuilder
    private var trailingButton: some View {
        if model.isSending && !model.canSend {
            JarvisComposerIconButton(
                title: model.isCancelling ? "Cancelling turn" : "Stop response",
                systemImage: "stop.fill",
                identifier: "chat.stop",
                hint: model.fixtureMode ? "Cancellation is disabled with fixture data." : "",
                isDisabled: model.fixtureMode || model.isCancelling || !model.canCancel,
                isBusy: model.isCancelling,
                iconSize: JarvisDesignTokens.chatComposerIconSize - 4,
                action: { Task { await model.cancel() } }
            )
        } else if model.canSend {
            JarvisComposerIconButton(
                title: copy(.sendMessage),
                systemImage: "paperplane.fill",
                identifier: "chat.send",
                hint: sendHint,
                action: {
                    dictation.stop()
                    sendMessage()
                }
            )
        } else {
            JarvisComposerIconButton(
                title: copy(.voiceMode),
                systemImage: "waveform",
                identifier: "chat.mode",
                action: {
                    dictation.stop()
                    onNavigate(.voice)
                }
            )
        }
    }

    @ViewBuilder
    private var videoTile: some View {
        if isVideoEnabled, let cameraCapture {
            ZStack(alignment: .topTrailing) {
                VoiceCameraPreview(session: cameraCapture.session)
                    .accessibilityLabel(copy(.videoOn))
                JarvisIconButton(
                    title: copy(.disableVideo),
                    systemImage: "xmark",
                    identifier: "video.stop",
                    action: stopVideo
                )
                VStack {
                    Spacer()
                    JarvisCameraControls(camera: cameraCapture, language: appLanguage, usesTorch: true)
                        .jarvisPadding(.bottom, .compact)
                }
                .frame(maxWidth: .infinity)
            }
            .frame(
                width: JarvisChatScreenMetrics.chatVideoTileWidth,
                height: JarvisChatScreenMetrics.chatVideoTileHeight
            )
            .clipShape(RoundedRectangle(cornerRadius: theme.radius.surface, style: .continuous))
            .padding(.trailing, JarvisDesignTokens.chatHorizontalInset)
            .padding(.top, JarvisDesignTokens.chatMessageSpacing)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("chat.videoTile")
        }
    }

    private var plusMenu: some View {
        let attachmentsFull = model.pendingAttachments.count >= ChatAttachmentLimits.maximumCount
        return JarvisComposerPlusMenu(
            title: copy(.plusMenuLabel),
            hint: copy(isPreparingCamera ? .cameraStarting : .plusMenuHint),
            identifier: "chat.plus",
            isDisabled: model.isSending || isPreparingCamera,
            copy: copy,
            isScreenSharing: isScreenSharing,
            isVideoEnabled: isVideoEnabled,
            screenShareDisabled: model.fixtureMode || screenShare.state == .starting,
            videoDisabled: model.fixtureMode,
            attachDisabled: model.fixtureMode || attachmentsFull,
            cameraDisabled: (model.fixtureMode && !usesCameraStub) || attachmentsFull,
            onAction: performPlusAction
        )
    }

    private func performPlusAction(_ action: JarvisComposerPlusAction) {
        switch action {
        case .testRuntime:
            deferred { presentedSheet = .runtimeTest }
        case .shareScreen:
            deferred {
                if isScreenSharing { stopScreenSharing() } else { openScreenSharePicker() }
            }
        case .video:
            deferred(toggleVideo)
        case .files:
            deferred { fileImporterPresented = true }
        case .photos:
            deferred { photosPickerPresented = true }
        case .camera:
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

    /// UI tests run in the simulator without a camera; they present the real sheet over an idle session.
    private var usesCameraStub: Bool {
#if targetEnvironment(simulator)
        model.fixtureMode && ProcessInfo.processInfo.arguments.contains("--ui-test-camera-sheet")
#else
        false
#endif
    }

    private func openCameraForPhoto() {
        guard !model.fixtureMode || usesCameraStub else { return }
        if usesCameraStub {
            stopCameraAfterPhoto = true
            cameraCapture = VoiceCameraCapture()
            presentedSheet = .camera
            return
        }
        if isScreenSharing { stopScreenSharing() }
        stopCameraAfterPhoto = cameraCapture == nil
        if cameraCapture != nil {
            presentedSheet = .camera
            return
        }
        let requestID = UUID()
        cameraPreparationID = requestID
        isPreparingCamera = true
        Task {
            let capture = await makeCameraCapture()
            guard cameraPreparationID == requestID else {
                capture?.stop()
                return
            }
            isPreparingCamera = false
            guard let capture else { return }
            cameraCapture = capture
            presentedSheet = .camera
        }
    }

    private func toggleVideo() {
        guard !model.fixtureMode else { return }
        if isVideoEnabled {
            stopVideo()
            return
        }
        if isScreenSharing { stopScreenSharing() }
        let requestID = UUID()
        cameraPreparationID = requestID
        isPreparingCamera = true
        Task {
            let capture = await makeCameraCapture()
            guard cameraPreparationID == requestID else {
                capture?.stop()
                return
            }
            isPreparingCamera = false
            guard let capture else { return }
            cameraCapture = capture
            isVideoEnabled = true
        }
    }

    private func makeCameraCapture() async -> VoiceCameraCapture? {
        guard await VoiceCameraCapture.requestAccess() else {
            model.actionError = copy(.cameraPermissionDenied)
            return nil
        }
        let capture = VoiceCameraCapture()
        do {
            try capture.start()
            model.actionError = nil
            return capture
        } catch {
            capture.stop()
            model.actionError = copy(.cameraUnavailable)
            return nil
        }
    }

    private func captureCameraPhoto() {
        guard !isCapturingPhoto else { return }
        guard let capture = cameraCapture else {
            model.actionError = copy(.cameraFrameUnavailable)
            return
        }
        guard model.pendingAttachments.count < ChatAttachmentLimits.maximumCount else {
            model.actionError = copy(.attachmentLimitReached)
            cancelCameraPhoto()
            return
        }
        let captureID = UUID()
        photoCaptureID = captureID
        isCapturingPhoto = true
        Task {
            do {
                let data = try await capture.captureStillPhoto()
                guard photoCaptureID == captureID, cameraCapture === capture else { return }
                completeCameraPhoto(data)
            } catch {
                guard photoCaptureID == captureID, cameraCapture === capture else { return }
                isCapturingPhoto = false
                model.actionError = copy(.cameraFrameUnavailable)
                cancelCameraPhoto()
            }
        }
    }

    private func completeCameraPhoto(_ data: Data) {
        photoCaptureID = UUID()
        isCapturingPhoto = false
        model.addAttachment(
            name: "Photo \(model.pendingAttachments.count + 1).jpg",
            contentType: "image/jpeg",
            data: data
        )
        presentedSheet = nil
        if stopCameraAfterPhoto {
            cameraCapture?.stop()
            cameraCapture = nil
        }
        stopCameraAfterPhoto = false
    }

    private func cancelCameraPhoto() {
        photoCaptureID = UUID()
        isCapturingPhoto = false
        presentedSheet = nil
        if stopCameraAfterPhoto {
            cameraCapture?.stop()
            cameraCapture = nil
        }
        stopCameraAfterPhoto = false
    }

    private func stopVideo() {
        guard !usesCameraStub else { return }
        cameraPreparationID = UUID()
        isPreparingCamera = false
        isVideoEnabled = false
        if case .camera? = presentedSheet { presentedSheet = nil }
        stopCameraAfterPhoto = false
        isCapturingPhoto = false
        cameraCapture?.stop()
        cameraCapture = nil
    }

    private func openScreenSharePicker() {
        guard !model.fixtureMode else { return }
        stopVideo()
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
        dictation.stop()
        if !model.isSending, let source = liveSource {
            let frame = source == .screen ? screenShareBridge.latestFrame() : cameraCapture?.latestFrame()
            guard let frame else {
                model.actionError = copy(source == .screen ? .screenFrameUnavailable : .cameraFrameUnavailable)
                return
            }
            sendRevision += 1
            model.send(visualFrame: PendingVisualFrame(source: source, jpeg: frame))
            return
        }
        sendRevision += 1
        model.send()
    }

    /// The live input Jarvis is receiving, if any: a screen share or the camera video.
    private var liveSource: VoiceScreenSource? {
        if isScreenSharing { return .screen }
        if isVideoEnabled { return .camera }
        return nil
    }

    private func updateLiveStream() {
        switch liveSource {
        case .screen?:
            model.startLiveStream(source: .screen) { VoiceScreenShareBridge().latestFrame() }
        case .camera?:
            guard let camera = cameraCapture else { return }
            model.startLiveStream(source: .camera) { camera.latestFrame() }
        case nil:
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
        .padding(.horizontal, JarvisDesignTokens.chatHorizontalInset)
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
        do {
            let files = try result.get()
            let availableCount = max(0, ChatAttachmentLimits.maximumCount - model.pendingAttachments.count)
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
                    data: try Data(contentsOf: url, options: .mappedIfSafe)
                )
            }
        } catch {
            model.actionError = "Jarvis could not read this file."
        }
    }

    private func importPhotos(_ selection: [PhotosPickerItem]) async {
        defer { photoSelection = [] }
        let availableCount = max(0, ChatAttachmentLimits.maximumCount - model.pendingAttachments.count)
        guard selection.count <= availableCount else {
            model.actionError = "You can attach up to five files."
            return
        }
        for item in selection {
            do {
                guard let data = try await item.loadTransferable(type: Data.self),
                      let image = UIImage(data: data),
                      let jpeg = image.jpegData(compressionQuality: JarvisChatScreenMetrics.chatPhotoCompressionQuality) else {
                    model.actionError = "Jarvis could not read this photo."
                    return
                }
                model.addAttachment(
                    name: "Photo \(model.pendingAttachments.count + 1).jpg",
                    contentType: "image/jpeg",
                    data: jpeg
                )
            } catch {
                model.actionError = "Jarvis could not read this photo."
                return
            }
        }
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

/// Camera state shared by the video-tile controls and the camera sheet, so flipping or changing lens updates both.
@MainActor
@Observable
private final class JarvisCameraControlsModel {
    let camera: VoiceCameraCapture
    var flash: AVCaptureDevice.FlashMode
    var torchOn = false
    var position: AVCaptureDevice.Position
    var lens: VoiceCameraLens
    var lenses: [VoiceCameraLens]

    init(camera: VoiceCameraCapture) {
        self.camera = camera
        flash = camera.flashMode
        position = camera.position
        lens = camera.lens
        lenses = VoiceCameraCapture.availableLenses(position: camera.position)
    }

    var flipTarget: AVCaptureDevice.Position { position == .front ? .back : .front }

    func toggleFlash() {
        flash = flash == .auto ? .on : (flash == .on ? .off : .auto)
        camera.flashMode = flash
    }

    func toggleTorch() {
        torchOn.toggle()
        camera.setTorch(torchOn)
    }

    func flip() {
        let target = flipTarget
        let available = VoiceCameraCapture.availableLenses(position: target)
        let preferred = available.contains(lens) ? lens : (available.contains(.wide) ? .wide : available.first)
        guard let preferred else { return }
        select(position: target, lens: preferred)
    }

    func select(lens newLens: VoiceCameraLens) {
        select(position: position, lens: newLens)
    }

    private func select(position newPosition: AVCaptureDevice.Position, lens newLens: VoiceCameraLens) {
        do {
            try camera.select(position: newPosition, lens: newLens)
            position = camera.position
            lens = camera.lens
            lenses = VoiceCameraCapture.availableLenses(position: position)
            torchOn = false
        } catch {
            position = camera.position
            lens = camera.lens
        }
    }

    func magnificationTitle(_ option: VoiceCameraLens) -> String {
        let factor = VoiceCameraCapture.magnification(of: option, position: position)
        let number = factor.truncatingRemainder(dividingBy: 1) == 0 ? String(Int(factor)) : String(factor)
        return number + "×"
    }
}

private struct JarvisCameraControls: View {
    let language: JarvisAppLanguage
    var usesTorch = false
    @State private var model: JarvisCameraControlsModel

    init(camera: VoiceCameraCapture, language: JarvisAppLanguage, usesTorch: Bool = false) {
        self.language = language
        self.usesTorch = usesTorch
        _model = State(initialValue: JarvisCameraControlsModel(camera: camera))
    }

    private func copy(_ key: JarvisChatLocalizationKey) -> String {
        JarvisChatLocalization.string(key, language: language)
    }

    private var lightSymbol: String {
        if usesTorch { return model.torchOn ? "bolt.fill" : "bolt.slash" }
        switch model.flash {
        case .on: return "bolt.fill"
        case .off: return "bolt.slash"
        default: return "bolt.badge.automatic"
        }
    }

    private var lightLabel: String {
        if usesTorch { return copy(model.torchOn ? .torchOff : .torchOn) }
        switch model.flash {
        case .on: return copy(.flashOn)
        case .off: return copy(.flashOff)
        default: return copy(.flashAuto)
        }
    }

    var body: some View {
        HStack(spacing: 6) {
            if usesTorch ? model.camera.hasTorch : model.camera.hasFlash {
                JarvisIconButton(
                    title: lightLabel,
                    systemImage: lightSymbol,
                    identifier: "camera.flash",
                    action: usesTorch ? model.toggleTorch : model.toggleFlash
                )
            }
            if VoiceCameraCapture.hasCamera(position: model.flipTarget) {
                JarvisIconButton(
                    title: copy(.flipCamera),
                    systemImage: "camera.rotate",
                    identifier: "camera.flip",
                    action: model.flip
                )
            }
            if model.lenses.count > 1 {
                JarvisMenuButton(
                    title: copy(.cameraLens),
                    systemImage: "camera.metering.matrix",
                    identifier: "camera.lens",
                    text: model.magnificationTitle(model.lens),
                    value: copy(model.lens.localizationKey)
                ) {
                    Picker(copy(.cameraLens), selection: Binding(get: { model.lens }, set: { model.select(lens: $0) })) {
                        ForEach(model.lenses) { option in
                            Text(copy(option.localizationKey)).tag(option)
                        }
                    }
                }
            }
        }
    }
}

/// Picture-only camera. Like the stock Camera app, the lens buttons sit just above the shutter row, with flash
/// and switch camera on either side of the shutter, so every control is within thumb reach.
private struct JarvisChatCameraSheet: View {
    let camera: VoiceCameraCapture
    let language: JarvisAppLanguage
    let copyText: (JarvisChatLocalizationKey) -> String
    let closeTitle: String
    let takePhotoTitle: String
    let takingPhotoTitle: String
    let isCapturingPhoto: Bool
    let onCapture: () -> Void
    let onCancel: () -> Void
    @State private var model: JarvisCameraControlsModel

    init(
        camera: VoiceCameraCapture,
        language: JarvisAppLanguage,
        copyText: @escaping (JarvisChatLocalizationKey) -> String,
        closeTitle: String,
        takePhotoTitle: String,
        takingPhotoTitle: String,
        isCapturingPhoto: Bool,
        onCapture: @escaping () -> Void,
        onCancel: @escaping () -> Void
    ) {
        self.camera = camera
        self.language = language
        self.copyText = copyText
        self.closeTitle = closeTitle
        self.takePhotoTitle = takePhotoTitle
        self.takingPhotoTitle = takingPhotoTitle
        self.isCapturingPhoto = isCapturingPhoto
        self.onCapture = onCapture
        self.onCancel = onCancel
        _model = State(initialValue: JarvisCameraControlsModel(camera: camera))
    }

    private var flashSymbol: String {
        switch model.flash {
        case .on: "bolt.fill"
        case .off: "bolt.slash"
        default: "bolt.badge.automatic"
        }
    }

    private var flashLabel: String {
        switch model.flash {
        case .on: copyText(.flashOn)
        case .off: copyText(.flashOff)
        default: copyText(.flashAuto)
        }
    }

    private var hasDevice: Bool { !camera.session.inputs.isEmpty }

    var body: some View {
        VStack {
            HStack {
                Spacer()
                JarvisIconButton(
                    title: closeTitle,
                    systemImage: "xmark",
                    identifier: "camera.close",
                    action: onCancel
                )
            }
            Spacer()
            lensButtons
            HStack {
                sideControl(visible: camera.hasFlash) {
                    JarvisIconButton(
                        title: flashLabel,
                        systemImage: flashSymbol,
                        identifier: "camera.flash",
                        action: model.toggleFlash
                    )
                }
                JarvisShutterButton(
                    title: isCapturingPhoto ? takingPhotoTitle : takePhotoTitle,
                    isBusy: isCapturingPhoto,
                    isDisabled: !hasDevice,
                    action: onCapture
                )
                .frame(maxWidth: .infinity)
                sideControl(visible: VoiceCameraCapture.hasCamera(position: model.flipTarget)) {
                    JarvisIconButton(
                        title: copyText(.flipCamera),
                        systemImage: "camera.rotate",
                        identifier: "camera.flip",
                        action: model.flip
                    )
                }
            }
            .padding(.bottom, JarvisDesignTokens.voiceControlBottomInset)
        }
        .padding(JarvisDesignTokens.voiceStatusSpacing)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background {
            ZStack {
                JarvisScreenBackground()
                VoiceCameraPreview(session: camera.session)
            }
            .ignoresSafeArea()
            .accessibilityHidden(true)
        }
    }

    private var lensButtons: some View {
        HStack(spacing: 10) {
            ForEach(model.lenses.isEmpty ? [VoiceCameraLens.wide] : model.lenses) { option in
                JarvisIconButton(
                    title: copyText(option.localizationKey),
                    systemImage: nil,
                    identifier: "camera.lens.\(option.rawValue)",
                    text: model.magnificationTitle(option),
                    isDisabled: !hasDevice,
                    isSelected: option == model.lens
                ) { model.select(lens: option) }
                .accessibilityValue(model.magnificationTitle(option))
            }
        }
        .jarvisPadding(.bottom, .large)
    }

    @ViewBuilder
    private func sideControl<Content: View>(visible: Bool, @ViewBuilder _ content: () -> Content) -> some View {
        Group {
            if visible { content() } else { Color.clear }
        }
        .frame(maxWidth: .infinity)
    }
}

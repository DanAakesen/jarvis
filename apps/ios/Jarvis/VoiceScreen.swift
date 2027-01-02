import AVFoundation
import JarvisCore
import LivePeerPrototype
import ReplayKit
import SwiftUI
import UIKit

enum VoiceScreenMetrics {
    static let voiceVerticalSwipeDistance: CGFloat = 32
    static let voicePanelEdgeInset: CGFloat = 14
    static let panelMotion: Animation = .smooth(duration: 0.55)
    /// The live video and the photo window grow into the window slot in 420 ms.
    static let videoMotion: Animation = .smooth(duration: 0.42)
    static let voiceVideoFrameInset: CGFloat = 12
    static let voiceVideoEntranceScale: CGFloat = 0.92
    static let voiceMinimizeSpringResponse: CGFloat = 0.38
    static let voiceMinimizeSpringDamping: CGFloat = 0.9
}

/// Keeps a layer mounted, with its state, while it is not shown: the windows during typing with the keyboard up.
private struct VoiceStageHidden: ViewModifier {
    let isHidden: Bool

    func body(content: Content) -> some View {
        content
            .opacity(isHidden ? 0 : 1)
            .allowsHitTesting(!isHidden)
            .accessibilityHidden(isHidden)
    }
}

struct VoiceScreenView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisBackgroundPaused) private var isCovered
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.jarvisWorkspaceRuntime) private var workspaceRuntime
    let model: VoiceScreenModel
    let language: JarvisAppLanguage
    var fixtureMode = false
    let onMinimize: () -> Void
    let onEnd: () -> Void
    /// Opens the Usage page on its Live check, for a Live call that ended without Dan ending it.
    var onOpenLiveUsage: () -> Void = {}

    var work = SynapseTurn()
    var onAttach: ((JarvisComposerPlusAction) -> Void)?

    @State private var showsCameraScreen = false
    @State private var videoExpanded = false
    @State private var videoFocus = VoiceVideoFocusTarget()
    @State private var previewPosition: VoiceVideoPreviewPosition?
    @State private var previewHidden = false
    @State private var showsLookups = false
    @State private var screenSharePickerToken = 0
    @State private var screenShareProblem: String?
    @State private var expandedWindow = false
    @State private var windowPresent = false
    @State private var showsPlus = false
    @State private var hasEntered = false
    @State private var windowContentHeight: CGFloat?
    @State private var typedFocused = false
    /// The caption words already dropped in under the camera, kept while the preview changes size.
    @State private var captionCascade = VoiceCaptionCascadeStore()
    @ScaledMetric(relativeTo: .body) private var scaledCaptionOlderSize = JarvisFont.readable(VoiceDesign.captionOlderSize)
    @ScaledMetric(relativeTo: .body) private var scaledCaptionCurrentSize = JarvisFont.readable(VoiceDesign.captionCurrentSize)

    var body: some View {
        VStack(spacing: 0) {
            if !showsFullScreenVideo {
                TimelineView(.periodic(from: .now, by: 1)) { tick in
                    HStack(spacing: 0) {
                        JarvisChatHeader(
                            title: JarvisDestination.chat.localizedTitle(language: language), language: language,
                            state: callTitle(at: tick.date), active: model.isSessionActive
                        )
                        .environment(\.jarvisHeaderSlot, .top)
                        if !model.workRows.isEmpty {
                            JarvisLabelledButton(title: "Stop", systemImage: "stop.circle",
                                                 identifier: "voice.lookups", isCompact: true) { showsLookups = true }
                                .jarvisPadding(.trailing, .medium)
                        }
                    }
                }
            }
            GeometryReader { geometry in
                ZStack(alignment: .top) {
                    synapseColumn(size: geometry.size)
                        .modifier(VoiceStageHidden(isHidden: showsFullScreenVideo))
                    if showsFullScreenVideo {
                        fullScreenVideoControls.frame(height: geometry.size.height, alignment: .bottom)
                    }
                    if showsPlus && model.callModel != .live {
                        plusLayer.transition(plusTransition)
                    }
                }
                .frame(width: geometry.size.width, height: geometry.size.height)
                .jarvisAnimation(VoiceDesign.fadeAnimation, value: showsPlus)
                .jarvisAnimation(VoiceScreenMetrics.videoMotion, value: videoMode)
                .jarvisAnimation(VoiceScreenMetrics.videoMotion, value: model.sharedPhoto != nil)
            }
            VoiceFooter(
                model: model, language: language, fixtureMode: fixtureMode,
                allowsCaptionsToggle: allowsFixtureCaptionsToggle, hasEntered: hasEntered,
                isTypedFocused: $typedFocused, showsPlus: $showsPlus, expandedWindow: $expandedWindow,
                onEnd: endVoice, onAttach: onAttach, isOnPicture: showsFullScreenVideo, isCompact: isCameraLayout
            )
        }
        // Resolve the stage separately from the call lifecycle and presentation modifiers on the phone stack.
        .jarvisTypeBoundary()
        // Behind the stage and footer, and out to the screen's edges. The camera belongs to the call, not to this view.
        .background {
            Group {
                if showsFullScreenVideo {
                    VoiceFullScreenVideo(
                        session: model.camera?.session,
                        feed: model.liveCameraPreviewFeed,
                        isPaused: model.isCameraInterrupted,
                        focusTarget: videoFocus,
                        onFocus: { model.focusVideo(atDevicePoint: $0) }
                    )
                    .transition(.opacity)
                }
            }
            .jarvisAnimation(VoiceScreenMetrics.videoMotion, value: videoMode)
        }
        .toolbar(.hidden, for: .navigationBar)
        .sheet(isPresented: $showsLookups) {
            ScrollView { VoiceWorkRows(model: model, language: language) }
                .jarvisSheetChrome(detents: [.medium, .large], dragIndicator: .visible)
        }
        .onAppear {
            showsPlus = model.screenshotOpensPlus
            videoExpanded = model.screenshotVideoExpanded
#if targetEnvironment(simulator) && DEBUG
            if ProcessInfo.processInfo.arguments.contains(where: { $0.hasPrefix("--screenshot-camera=") }) {
                showsCameraScreen = true
            }
            model.startFixtureCaptionStreamIfNeeded()
#endif
            // The voice screen shows the stopped call itself.
            model.acknowledgeStop()
            enter()
        }
        .onDisappear {
            model.startsWithCamera = false
            model.clearLaunchOrigin()
            model.clearHomeBriefing()
        }
        .task { await startOnce(isCovered: isCovered) }
        .onChange(of: isCovered) { _, covered in
            if !covered { Task { await startOnce(isCovered: covered) } }
        }
        .onChange(of: scenePhase) { _, phase in
            // Coming back (Settings, an unlock, Control Center) only refreshes what is shown. A call starts from
            // Dan's own tap on Start voice again, or from the first open of this screen (`startOnce`).
            if !fixtureMode, phase == .active {
                model.refreshCameraPermissionState()
                model.refreshMicrophonePermissionState()
            }
        }
        .onChange(of: model.isCameraEnabled) { _, enabled in
            if !enabled {
                videoExpanded = false
                previewHidden = false
                previewPosition = nil
            }
        }
        .onChange(of: model.liveShareIsBusy(.camera)) { _, active in
            if !active { previewPosition = nil }
        }
        .onChange(of: model.workRows.isEmpty) { _, empty in
            if empty { showsLookups = false }
        }
        .onChange(of: model.offersTyping) { _, offered in
            if !offered { typedFocused = false }
        }
        .onChange(of: model.isCaptionsEnabled) { _, enabled in
            if !enabled { captionCascade.cascade.reset() }
        }
        .fullScreenCover(isPresented: $showsCameraScreen, onDismiss: { model.refreshCameraPosition() }) {
            JarvisCameraScreen(
                sharedCapture: model.isCameraEnabled ? model.camera : nil,
                sharedInterrupted: model.isCameraInterrupted
            ) { photo in
                model.attachPhoto(photo)
            }
        }
        .modifier(VoiceLiveAdditions(model: model, videoExpanded: $videoExpanded))
        .background {
            VoiceSystemBroadcastPicker(
                accessibilityLabel: JarvisVoiceLocalization.string(.broadcastPicker),
                presentationToken: screenSharePickerToken &+ model.liveBroadcastPickerToken
            )
            .frame(width: 1, height: 1) // design-guard: allow numericFrame — hidden system screen-sharing picker
            .opacity(0.01)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
        .alert(
            JarvisVoiceLocalization.string(.shareScreen),
            isPresented: Binding(
                get: { screenShareProblem != nil },
                set: { if !$0 { screenShareProblem = nil } }
            )
        ) {
            Button(JarvisVoiceLocalization.string(.close), role: .cancel) {}
        } message: {
            Text(screenShareProblem ?? "")
        }
    }

    // MARK: State

    private var isError: Bool {
        model.voiceState == .failed || model.microphoneDenied || model.signInRequired || model.awaitsStart
    }

    private var isReconnecting: Bool {
        if case .reconnecting = model.voiceState { return true }
        return false
    }

    /// A Live call that a newer call replaced is a caution, not a fault; every other end that is not Dan's is critical.
    /// A screen that rests after a session change, with no call and nothing wrong, is a caution too.
    private var endTone: VoiceTone { model.liveWasReplaced || model.awaitsStart ? .caution : .critical }

    /// What the message box says: the failure's own words, else why the microphone failed, else that voice is not
    /// running. The microphone words go away once the system's permission is on again, so a Start voice again that
    /// reads "Microphone unavailable" never stays after Dan has fixed it.
    private var failureText: String {
        if let message = model.errorMessage { return message }
        return model.failureAction == .openSettings ? voice(.microphoneUnavailable) : voice(.voiceStopped)
    }

    private var showsCaptionsArea: Bool {
        model.isCaptionsEnabled && !isError && !expandedWindow
    }

    private var compactCaptionsMinimumHeight: Double {
        VoiceCaptionLayout.compactMinimumHeight(
            scaledOlderFontSize: Double(scaledCaptionOlderSize),
            scaledCurrentFontSize: Double(scaledCaptionCurrentSize),
            lineSpacing: Double(VoiceDesign.captionLineSpacing),
            bottomPadding: Double(VoiceDesign.columnGap),
            baseMinimum: VoiceStageLayout.compactCaptionsMinHeight
        )
    }

    private func callTitle(at date: Date) -> String {
        guard model.isAudioReady, !isError, !isReconnecting, let start = model.sessionStartedAt else { return stateText }
        return "On call · \(VoiceMiniBar.clock(from: start, to: date))"
    }

    private var actions: [SynapseAction] {
        let live = model.callModel == .live
        let camera = live ? model.liveShowsCamera : model.isCameraEnabled
        let screen = live ? model.liveShowsScreen : model.isScreenSharing
        let cameraBusy = live ? model.liveShareIsBusy(.camera) : model.isCameraStarting
        let screenBusy = live && model.liveShareIsBusy(.screen)
        let available = model.canUseControls && !model.visualInputUnavailable
        let canCamera = live ? model.liveCanStartShare(.camera) : available && !cameraBusy
        let canScreen = live ? model.liveCanStartShare(.screen) : available && VoiceBroadcastExtension.isInstalled
        let pc = work.steps.contains { $0.status == .running && $0.tool.hasPrefix("pc_") }
        return [
            SynapseAction(id: "Camera", symbol: "video", status: camera ? "Live" : cameraBusy ? "Starting" : canCamera ? "Off" : "Unavailable",
                          active: camera, action: camera || canCamera || (live && cameraBusy) ? toggleCamera : nil),
            SynapseAction(id: "Screen", symbol: "rectangle.on.rectangle", status: screen ? "Live" : screenBusy ? "Starting" : canScreen ? "Off" : "Unavailable",
                          active: screen, action: screen || canScreen || screenBusy ? toggleScreen : nil),
            SynapseAction(id: "PC", symbol: "desktopcomputer", status: pc ? "Working" : "Unavailable",
                          active: pc, action: nil)
        ]
    }

    private func toggleCamera() {
        if model.isCameraEnabled || model.liveShareIsBusy(.camera) {
            stopVideo()
        } else {
            Task { await model.startCamera() }
        }
    }

    private func toggleScreen() {
        if model.callModel == .live {
            if model.liveShareIsBusy(.screen) { model.stopLiveShare(.screen) }
            else { model.startLiveShare(.screen) }
        } else if model.isScreenSharing {
            model.requestStopScreenSharing()
        } else if VoiceBroadcastExtension.isInstalled {
            screenSharePickerToken += 1
        } else {
            screenShareProblem = voice(.screenShareUnavailable)
        }
    }

    /// The footer is outside the scrolling content. Even with large text or a keyboard, End stays reachable.
    private func synapseColumn(size: CGSize) -> some View {
        let tall = !model.isCaptionsEnabled && !isCameraLayout && !windowPresent && !isError &&
            !showsVideoWindow && photoWindowData == nil && !previewHidden && !model.isLivePreviewHidden
        let target = model.isCaptionsEnabled ? SynapseDesign.preview : SynapseDesign.largePreview
        let below = SynapseDesign.callHeight + SynapseDesign.cameraGap
        let picture = videoMode == .small && !typedFocused && !expandedWindow
        let previewBottom = below + target * 4 / 3
        let reserved = picture ? previewBottom : (typedFocused ? 0 : SynapseDesign.callHeight)
        return ScrollView {
            VStack(spacing: 0) {
                if !expandedWindow && !typedFocused {
                    JarvisSynapseStage(turn: work, busy: work.current != nil, call: model, actions: actions,
                                       tall: tall, paused: orbIsPaused)
                        .simultaneousGesture(minimizeGesture)
                        .modifier(VoiceMinimizeAction(
                            isEnabled: model.isSessionActive && !model.showsConnectionRecovery, action: minimizeVoice
                        ))
                        .opacity(showsPlus && model.callModel != .live ? VoiceDesign.sheetDimmedOpacity : 1)
                    if picture {
                        Color.clear.frame(height: previewBottom - SynapseDesign.callHeight)
                    }
                    videoWindowLayer
                }
                windowLayer(size: size)
                if !expandedWindow && !showsFullScreenVideo {
                    VStack(spacing: theme.spacing.small) {
                        message
                        if showsCaptionsArea {
                            VoiceCaptionsView(
                                model: model, isCompactForWindow: windowPresent || typedFocused || picture,
                                compactMinHeight: picture ? 0 : CGFloat(compactCaptionsMinimumHeight),
                                isCameraPreview: picture
                            )
                            .frame(height: max(picture ? SynapseDesign.cameraCaptionHeight : SynapseDesign.captionHeight,
                                               size.height - reserved - (windowContentHeight ?? 0) - theme.spacing.small))
                            .opacity(isReconnecting ? VoiceDesign.captionsReconnectingOpacity : 1)
                        }
                    }
                    .padding(.horizontal, VoiceDesign.columnSideInset)
                    .padding(.top, theme.spacing.small)
                    .transition(.opacity)
                }
            }
            .frame(maxWidth: .infinity, minHeight: size.height, alignment: .top)
            .overlay(alignment: .topLeading) {
                if picture {
                    VoiceVideoTile(
                        session: model.camera?.session, feed: model.liveCameraPreviewFeed,
                        isPaused: model.isCameraInterrupted, canSwitch: canSwitchVideo,
                        area: CGSize(width: size.width, height: max(size.height, previewBottom)),
                        bottomClearance: 0, position: $previewPosition, belowActions: below, targetWidth: target,
                        onExpand: { videoExpanded = true }, onStop: stopVideo,
                        onSwitch: switchVideo, onHidePreview: hideVideoPreview,
                        framing: model.videoFraming, onZoom: { model.setVideoZoom(.step($0)) }
                    )
                    .transition(videoTransition)
                }
            }
            .jarvisAnimation(VoiceDesign.fadeAnimation, value: showsCaptionsArea)
            .jarvisAnimation(SynapseDesign.motion, value: target)
        }
        .scrollBounceBehavior(.basedOnSize)
        .scrollDismissesKeyboard(.interactively)
        .jarvisTypeBoundary()
    }

    private var videoMode: VoiceVideoMode {
        // A call that ended or failed keeps its message and Start voice again in view, with the preview small.
        let isExpanded = videoExpanded && !isError
        // A Live call shows the video it is sending, unless Dan put it away. Its camera notes are the source notice.
        if model.callModel == .live {
            return .showing(
                isSharing: model.liveCameraPreviewFeed != nil, isHidden: model.isLivePreviewHidden,
                isExpanded: isExpanded)
        }
        return .showing(
            isSharing: model.isCameraEnabled, isHidden: previewHidden, isExpanded: isExpanded,
            isRecovering: model.showsConnectionRecovery, isStarting: model.isCameraStarting,
            isRefused: model.cameraPermissionDenied, isUnavailable: model.cameraUnavailable)
    }

    private var showsFullScreenVideo: Bool { videoMode == .expanded }

    /// The camera is shown: a quieter state line, caption lines without a box and compact voice actions.
    private var isCameraLayout: Bool { videoMode == .small || videoMode == .expanded }

    private var fullScreenVideoControls: VoiceFullScreenVideoControls {
        VoiceFullScreenVideoControls(
            status: AnyView(fullScreenVideoStatus),
            captions: AnyView(fullScreenVideoCaptions),
            captionsMinimumHeight: CGFloat(compactCaptionsMinimumHeight),
            notices: AnyView(fullScreenVideoNotices),
            canSwitch: canSwitchVideo,
            hasTorch: model.hasTorch,
            isTorchOn: model.isTorchOn,
            isTyping: typedFocused,
            onDismissKeyboard: { typedFocused = false },
            onSwitch: switchVideo,
            onTorch: { model.toggleTorch() },
            onMinimize: { videoExpanded = false },
            onStop: stopVideo,
            onHidePreview: hideVideoPreview,
            framing: model.videoFraming,
            onZoom: { model.setVideoZoom(.step($0)) },
            onPinch: { model.pinchVideo(scale: $0, began: $1) },
            onFocus: { videoFocus.focus(atWindowPoint: $0) }
        )
    }

    private var fullScreenVideoStatus: some View {
        stateLine(
            cameraNote: model.isCameraInterrupted ? voice(.videoPaused) : nil, style: .pill, isOnPicture: true
        )
        .jarvisTypeBoundary()
    }

    /// The captions, when CC is on, right under the state pill. The stage under the video draws none.
    private var fullScreenVideoCaptions: some View {
        Group {
            if model.isCaptionsEnabled && !isError {
                VoiceCameraCaptions(model: model, cascade: captionCascade, isOnPicture: true)
                    .opacity(isReconnecting ? VoiceDesign.captionsReconnectingOpacity : 1)
                    .padding(.horizontal, VoiceDesign.columnSideInset - VoiceScreenMetrics.voiceVideoFrameInset)
                    .transition(.opacity)
            }
        }
        .jarvisAnimation(VoiceDesign.fadeAnimation, value: model.isCaptionsEnabled)
        .jarvisTypeBoundary()
    }

    /// Whatever the call has to say. The stage under the video draws none.
    private var fullScreenVideoNotices: some View {
        VStack(spacing: theme.spacing.small) {
            message
        }
        .jarvisTypeBoundary()
    }

    private func stateLine(
        cameraNote: String?, style: VoiceStateLine.Style = .detailed, isOnPicture: Bool = false
    ) -> VoiceStateLine {
        VoiceStateLine(
            style: style,
            text: stateText,
            model: isError || style != .detailed ? nil : model.callModelTitle,
            detail: stateDetail,
            sharing: model.isScreenSharing || model.liveShowsScreen ? voice(.sharingScreen) : nil,
            cameraNote: cameraNote,
            tone: stateTone,
            isWaiting: !fixtureMode && (model.voiceState == .thinking || model.showsWorking),
            live: isError ? nil : JarvisLiveIcon.Kind.voice(model.voiceState, isAudioReady: model.isAudioReady,
                                                           isMuted: model.isMuted),
            isWorking: !isError && model.showsWorking,
            isAnimated: !fixtureMode,
            isOnPicture: isOnPicture
        )
    }

    private var canSwitchVideo: Bool {
        model.callModel == .live ? model.canFlipLiveCamera : model.canSwitchCamera
    }

    private func switchVideo() {
        if model.callModel == .live {
            model.flipLiveCamera()
        } else {
            model.switchCamera()
        }
    }

    private func stopVideo() {
        if model.callModel == .live {
            model.stopLiveShare(.camera)
        } else {
            Task { await model.stopCamera() }
        }
    }

    private var hideVideoPreview: (() -> Void)? {
        {
            videoExpanded = false
            if model.callModel == .live { model.hideLivePreview() }
            else { previewHidden = true }
        }
    }

    /// The starting, refused and unavailable camera messages stand in the window slot.
    private var showsVideoWindow: Bool {
        switch videoMode {
        case .starting, .refused, .unavailable: true
        case .none, .small, .expanded: false
        }
    }

    /// A picture taken in the camera screen takes the window slot while nothing else needs it.
    private var photoWindowData: Data? {
        showsVideoWindow ? nil : model.sharedPhoto
    }

    private var videoTransition: AnyTransition {
        reduceMotion ? .opacity : .scale(scale: VoiceScreenMetrics.voiceVideoEntranceScale).combined(with: .opacity)
    }

    @ViewBuilder
    private var videoWindowLayer: some View {
        if showsVideoWindow || photoWindowData != nil {
            Group {
                switch videoMode {
                case .starting, .refused, .unavailable:
                    VoiceVideoMessageFrame(
                        mode: videoMode,
                        onOpenSettings: { model.openSettings() },
                        onClose: { model.dismissCameraProblem() },
                        onTryAgain: {
                            model.dismissCameraProblem()
                            Task { await model.startCamera() }
                        }
                    )
                case .none, .small, .expanded:
                    if let photo = photoWindowData {
                        VoicePhotoWindow(
                            photo: photo, delivery: model.photoSlot.delivery ?? .sending,
                            onClose: { model.closePhoto() })
                    }
                }
            }
            .frame(height: SynapseDesign.preview)
            .padding(.horizontal, VoiceScreenMetrics.voiceVideoFrameInset)
            .transition(videoTransition)
        }
    }

    /// The orb holds still while something covers it: an expanded window or the camera screen. A window that
    /// dims it leaves it moving.
    private var orbIsPaused: Bool {
        isCovered || expandedWindow || showsCameraScreen || showsFullScreenVideo
    }

    private func voice(_ key: JarvisVoiceLocalizationKey) -> String {
        JarvisVoiceLocalization.string(key, language: language)
    }

    private var stateText: String {
        if isError { return voice(.voiceStopped) }
        switch model.voiceState {
        case .idle, .connecting: return voice(.connectingJarvis)
        case .listening:
            if !model.isAudioReady { return voice(.openingMicrophone) }
            if model.isMuted { return voice(.microphoneMuted) }
            return voice(model.showsWorking ? .acting : .listening)
        case .thinking: return voice(model.showsWorking ? .acting : .thinking)
        // The orb follows the speech, but the words say Working while a tool still runs, so the work is seen (#2498).
        case .speaking: return voice(model.showsWorking ? .acting : .speaking)
        case .reconnecting: return voice(.reconnecting) + "…"
        case .failed: return voice(.voiceStopped)
        case .ended: return voice(.ended)
        }
    }

    private var stateDetail: String? {
        guard let attempt = VoiceOrbPresentation.reconnectAttempt(model.voiceState) else { return nil }
        return String(format: voice(.reconnectingTry), attempt.attempt, attempt.maximum)
    }

    private var stateTone: VoiceTone {
        if isError { return endTone }
        if isReconnecting || (model.voiceState == .listening && model.isMuted) { return .caution }
        if model.showsWorking { return .accent }
        switch model.voiceState {
        case .thinking, .speaking: return .accent
        default: return .neutral
        }
    }

    private func startVoice() async {
        workspaceRuntime?.beginVoiceVisuals()
        workspaceRuntime?.reportActive()
        await model.start()
    }

    /// The screen's one automatic start, for the open that Dan asked for (the Voice button, a Voice link, Home). It waits
    /// while the gate or the privacy cover is up, so no call, and no system microphone prompt, begins behind the Face ID
    /// prompt. The model spends it with the first start and withholds it after a session change, so Control Center,
    /// Settings, another app, or this screen being built again for a new session never start a call (`VoiceAutomaticStart`).
    private func startOnce(isCovered covered: Bool) async {
        guard !fixtureMode else { return model.releaseStartPriority() }
        guard model.claimAutomaticStart(isCovered: covered) else { return }
        if model.voiceState.canStartSession, !model.skipsAutomaticStart {
            #if targetEnvironment(simulator)
            if ProcessInfo.processInfo.arguments.contains("--screenshot-voice-activity-fixture") {
                return model.releaseStartPriority()
            }
            #endif
            // The panel shows what Jarvis presents during this session, never what was open before it.
            await startVoice()
        } else {
            model.releaseStartPriority()
        }
        if model.startsWithCamera {
            model.startsWithCamera = false
            await model.startCamera()
        }
    }

    private func endVoice() {
        Task {
            await model.end()
            onEnd()
        }
    }

    // MARK: Entrance

    private func enter() {
        guard !hasEntered else { return }
        if fixtureMode || reduceMotion {
            hasEntered = true
        } else {
            JarvisMotion.animate(VoiceDesign.entranceAnimation, profileScale: theme.motion.scale,
                                 reduceMotion: reduceMotion) { hasEntered = true }
        }
    }

    @ViewBuilder
    private var message: some View {
        // The Home message the call was opened for went stale before Dan's first ask. The call is open and its state is
        // not a failure, so this sits beside whatever else the screen says instead of replacing it.
        if let briefing = model.liveBriefingNotice {
            VoiceMessageBox(
                tone: .caution,
                text: briefing,
                actionTitle: LiveVoiceCopy.dismissNotice,
                actionIdentifier: "voice.live.briefing.dismiss",
                action: { model.dismissLiveBriefingNotice() }
            )
        }
        if let cameraNotice = model.cameraNotice {
            // A paused camera brings its ways out with it, as the preview and its Stop can be hidden.
            let stalled = model.stalledCameraZoom
            VoiceMessageBox(
                tone: .caution,
                text: cameraNotice,
                actionTitle: stalled == nil ? nil : LiveVoiceCopy.tryAgain,
                actionIdentifier: "voice.camera.retry",
                action: stalled.map { zoom in { model.setVideoZoom(.step(zoom)) } },
                secondActionTitle: stalled == nil ? nil : LiveVoiceCopy.stopVideo,
                secondActionIdentifier: "voice.camera.stop",
                secondAction: stalled == nil ? nil : { stopVideo() }
            )
        }
        if (model.liveCameraPreviewFeed != nil && model.isLivePreviewHidden) || previewHidden {
            JarvisLabelledButton(
                title: LiveVoiceCopy.showPreview, systemImage: "video", identifier: "voice.video.show", isCompact: true
            ) {
                if model.callModel == .live { model.showLivePreview() } else { previewHidden = false }
            }
        }
        if isError {
            VoiceMessageBox(
                tone: endTone,
                text: failureText,
                actionTitle: errorActionTitle,
                actionIdentifier: "voice.restart",
                action: errorAction,
                secondActionTitle: model.liveOffersUsageCheck ? LiveVoiceCopy.checkUsage : nil,
                secondActionIdentifier: "voice.live.usage",
                secondAction: model.liveOffersUsageCheck ? onOpenLiveUsage : nil
            )
        } else if let errorMessage = model.errorMessage {
            VoiceMessageBox(tone: .critical, text: errorMessage)
        } else if let notice = model.liveSourceNotice {
            liveSourceMessage(notice)
        } else if model.showsConnectionRecovery {
            VoiceMessageBox(
                tone: .caution,
                text: voice(.connectionDropped),
                actionTitle: model.connectionPresentationState == .lost
                    ? JarvisNotesLocalization.string(.voiceRetryNow, language: language) : nil,
                actionIdentifier: "voice.retryNow",
                action: { Task { await model.retryNow() } }
            )
        }
    }

    /// The camera or screen note with its one way out, or two for a camera with no picture. Each runs only on Dan's tap.
    private func liveSourceMessage(_ notice: LiveVoiceSourceNotice) -> some View {
        var title: String?
        var name = ""
        var action: (() -> Void)?
        var stop: (() -> Void)?
        switch notice.recovery {
        case let .restart(source):
            title = LiveVoiceCopy.restartCamera
            name = "restart"
            action = { model.restartLiveShare(source) }
            stop = { model.stopLiveShare(source) }
        case let .stop(source):
            title = LiveVoiceCopy.stopVideo
            name = "stop"
            action = { model.stopLiveShare(source) }
        case let .retry(source):
            title = LiveVoiceCopy.tryAgain
            name = "retry"
            action = { model.startLiveShare(source) }
        case .openSettings:
            title = voice(.openSettings)
            name = "settings"
            action = { model.openSettings() }
        case nil:
            break
        }
        return VoiceMessageBox(
            tone: notice.isProblem ? .critical : .caution,
            text: notice.text,
            actionTitle: title,
            actionIdentifier: "voice.live.source.\(name)",
            action: action,
            secondActionTitle: stop == nil ? nil : LiveVoiceCopy.stopVideo,
            secondActionIdentifier: "voice.live.source.stop",
            secondAction: stop
        )
        .accessibilityIdentifier("voice.live.source")
    }

    private var errorActionTitle: String? {
        switch model.failureAction {
        case .openSettings: return voice(.openSettings)
        case .startAgain: return model.retryStartsWithoutHomeMessage ? LiveVoiceCopy.startWithoutMessage : voice(.startVoiceAgain)
        case .none: return nil
        }
    }

    private var errorAction: (() -> Void)? {
        switch model.failureAction {
        case .openSettings: return { model.openSettings() }
        // Start voice again is Dan's tap and reads the saved model fresh; nothing under the cover can be tapped, and
        // this is the second guard.
        case .startAgain: return { guard !isCovered else { return }; Task { await startVoice() } }
        case .none: return nil
        }
    }

    @ViewBuilder
    private func windowLayer(size: CGSize) -> some View {
        if let workspaceRuntime {
            VoiceContentSlot(
                runtime: workspaceRuntime, language: language,
                maximumHeight: expandedWindow ? size.height : max(SynapseDesign.preview, size.height - SynapseDesign.callHeight),
                allowsPreviousResult: !isError && model.hasActiveToolWork,
                isPresent: $windowPresent, isExpanded: $expandedWindow, contentHeight: $windowContentHeight
            )
            .modifier(VoiceStageHidden(isHidden: typedFocused && !expandedWindow))
            .frame(height: typedFocused && !expandedWindow ? 0 : nil)
            .jarvisAnimation(VoiceScreenMetrics.panelMotion, value: expandedWindow)
        }
    }

    /// Allows local CC toggling only in the synthetic Simulator Voice weather fixture while keeping mic, add, and End
    /// non-interactive in fixture mode and leaving live UI unchanged.
    private var allowsFixtureCaptionsToggle: Bool {
#if targetEnvironment(simulator) && DEBUG
        let arguments = ProcessInfo.processInfo.arguments
        return fixtureMode
            && arguments.contains("--screenshot-voice-fixture")
            && arguments.contains("--screenshot-voice-weather")
#else
        return false
#endif
    }

    private var plusTransition: AnyTransition {
        reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity)
    }

    private var plusLayer: some View {
        ZStack(alignment: .bottom) {
            Color.clear
                .contentShape(Rectangle())
                .onTapGesture { showsPlus = false }
                .accessibilityHidden(true)
            VoicePlusSheet(
                rows: plusRows,
                windowsTitle: JarvisWorkspaceLocalization.string(.voiceWindows, language: language),
                windows: (workspaceRuntime?.voiceVisuals?.windows ?? []).map {
                    VoiceWindowRow(id: $0.id, title: $0.view.workspaceTitle(language: language))
                },
                selectedWindowID: workspaceRuntime?.voiceVisuals?.selectedID,
                onWindow: { id in
                    if let window = workspaceRuntime?.voiceVisuals?.windows.first(where: { $0.id == id }) {
                        workspaceRuntime?.reopenVoiceVisual(window)
                    }
                },
                onClose: { showsPlus = false }
            )
            .padding(.horizontal, VoiceDesign.sheetSideInset)
            .padding(.bottom, VoiceDesign.sheetBottom)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
    }

    private var plusRows: [VoicePlusRow] {
        var rows: [VoicePlusRow] = []
        if !model.workRows.isEmpty {
            rows.append(VoicePlusRow(id: "lookups", title: "Stop a lookup", systemImage: "stop.circle") {
                showsLookups = true
            })
        }
        if model.offersTyping {
            rows.append(VoicePlusRow(id: "type", title: "Type in call", systemImage: "keyboard") { typedFocused = true })
        }
        if let onAttach {
            rows.append(VoicePlusRow(id: "files", title: "Attach files", systemImage: "paperclip") { onAttach(.files) })
            rows.append(VoicePlusRow(id: "photos", title: "Attach photos", systemImage: "photo") { onAttach(.photos) })
        }
        rows.append(VoicePlusRow(
            id: "photo", title: voice(.camera), systemImage: "camera", isDisabled: model.visualInputUnavailable
        ) {
            showsCameraScreen = true
        })
        rows.append(VoicePlusRow(
            id: "share", title: voice(model.isScreenSharing ? .stopSharing : .shareScreen),
            systemImage: model.isScreenSharing ? "stop.circle" : "rectangle.on.rectangle",
            isDisabled: !model.isScreenSharing && model.visualInputUnavailable, action: toggleScreen
        ))
        rows.append(VoicePlusRow(
            id: "video", title: voice(model.isCameraEnabled ? .disableVideo : .enableVideo),
            systemImage: model.isCameraEnabled ? "video.slash" : "video",
            isDisabled: !model.isCameraEnabled && model.visualInputUnavailable, action: toggleCamera
        ))
        if model.isCameraEnabled, model.canSwitchCamera {
            rows.append(VoicePlusRow(id: "switchCamera", title: voice(.cameraSwitch), systemImage: "arrow.triangle.2.circlepath.camera") {
                model.switchCamera()
            })
        }
        rows.append(VoicePlusRow(
            id: "speaker", title: voice(.speaker),
            systemImage: model.isOnSpeaker ? "speaker.wave.3.fill" : "speaker.wave.1",
            isDisabled: !model.isAudioReady, isOn: model.isOnSpeaker
        ) {
            model.toggleSpeaker()
        })
        return rows
    }

    private var minimizeGesture: some Gesture {
        DragGesture(minimumDistance: VoiceScreenMetrics.voiceVerticalSwipeDistance)
            .onEnded { value in
                let direction = VoiceVerticalSwipe(
                    translation: value.translation, minimumDistance: VoiceScreenMetrics.voiceVerticalSwipeDistance
                )
                if direction == .down { minimizeVoice() }
            }
    }

    private func minimizeVoice() {
        guard model.isSessionActive, !model.showsConnectionRecovery else { return }
        if !reduceMotion {
            JarvisMotion.animate(.spring(
                response: VoiceScreenMetrics.voiceMinimizeSpringResponse,
                dampingFraction: VoiceScreenMetrics.voiceMinimizeSpringDamping
            ), profileScale: theme.motion.scale, reduceMotion: reduceMotion) {
                model.minimize()
                onMinimize()
            }
        } else {
            model.minimize()
            onMinimize()
        }
    }
}

/// A preview that is over takes its expanded size with it.
private struct VoiceLiveAdditions: ViewModifier {
    let model: VoiceScreenModel
    @Binding var videoExpanded: Bool

    func body(content: Content) -> some View {
        content
            .onChange(of: model.liveCameraPreviewFeed != nil) { _, shown in
                if !shown { videoExpanded = false }
            }
            // Show preview brings the small tile back, not the full screen.
            .onChange(of: model.isLivePreviewHidden) { _, hidden in
                if hidden { videoExpanded = false }
            }
    }
}

private struct VoiceMinimizeAction: ViewModifier {
    let isEnabled: Bool
    let action: () -> Void

    @ViewBuilder
    func body(content: Content) -> some View {
        if isEnabled {
            content.accessibilityAction(named: Text(JarvisVoiceLocalization.string(.minimize)), action)
        } else {
            content
        }
    }
}

/// A call that ended or failed while minimised: the bar has gone and the composer is back, so this notice says why
/// and offers Start voice again (which opens the voice screen). It stays until the owner acts, closes it or starts a
/// new call.
struct VoiceStoppedNotice: View {
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOverEnabled
    let model: VoiceScreenModel
    var announces = false
    let onOpen: () -> Void

    @ViewBuilder
    var body: some View {
        if model.stoppedWhileMinimized {
            JarvisToast(
                text: model.stoppedNotice,
                systemImage: "exclamationmark.triangle",
                actionTitle: JarvisVoiceLocalization.string(.startVoiceAgain),
                action: {
                    model.acknowledgeStop()
                    onOpen()
                },
                dismissLabel: JarvisChatLocalization.string(.dismiss),
                onDismiss: { model.closeStoppedNotice() },
                isStacked: true
            )
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("voice.stopped")
            .onAppear {
                guard announces, voiceOverEnabled else { return }
                AccessibilityNotification.Announcement(model.stoppedNotice).post()
            }
        }
    }
}

/// A Live call ended on a fault: its usage can be checked from Chat, Home or any page, without starting Voice again.
/// It stays until the usage page is opened, Dan closes it, a new call starts, or the account changes. A call the host
/// ended while it was minimised has its own notice first.
struct LiveUsageNotice: View {
    @Environment(\.jarvisOpenLiveUsage) private var openUsage
    let model: VoiceScreenModel

    @ViewBuilder
    var body: some View {
        if model.liveUsageCheckOffered, !model.stoppedWhileMinimized {
            JarvisToast(
                text: LiveVoiceCopy.message(.ended),
                systemImage: "clock",
                actionTitle: LiveVoiceCopy.checkUsage,
                action: openUsage,
                dismissLabel: LiveVoiceCopy.dismissUsageCheck,
                onDismiss: { model.dismissLiveUsageCheck() },
                isStacked: true
            )
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("voice.live.usageNotice")
        }
    }
}

private struct JarvisOpenLiveUsageKey: EnvironmentKey {
    static let defaultValue: () -> Void = {}
}

extension EnvironmentValues {
    /// Opens the Live usage check. The shell sets it once, so any page that shows `LiveUsageNotice` reaches it.
    var jarvisOpenLiveUsage: () -> Void {
        get { self[JarvisOpenLiveUsageKey.self] }
        set { self[JarvisOpenLiveUsageKey.self] = newValue }
    }
}

/// The minimised call (`.jv-pq-vbar`). It takes the composer's place on Home and Chat, so the two are never shown
/// together, and sits above the navigation on pages without a composer. The wave mark, the state with its looping
/// icon and the call's time, the last line said, Mute and End. Tapping the bar goes back to the voice screen.
struct VoiceMiniBar: View {
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOverEnabled
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    let model: VoiceScreenModel
    var announcesStatus = false
    let onRestore: () -> Void

    @ViewBuilder
    var body: some View {
        if model.isMinimized {
            controls
                .onChange(of: model.statusText) { _, status in
                    guard announcesStatus, voiceOverEnabled, scenePhase == .active else { return }
                    AccessibilityNotification.Announcement(status).post()
                }
        }
    }

    /// The last line said in the call, newest words kept when it is too long.
    private var lastLine: String? {
        let line = model.captionEntries.last?.text.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return line.isEmpty ? nil : line
    }

    /// "Camera on" (or "Video paused" while the system holds the camera): the camera keeps running while minimised.
    private var cameraNote: String? {
        guard model.isCameraEnabled || model.isCameraStarting || model.liveShowsCamera else { return nil }
        return JarvisVoiceLocalization.string(model.isCameraInterrupted ? .videoPaused : .videoOn)
    }

    /// The second line: the camera notice first, then the last line said.
    @ViewBuilder
    private var detailLine: some View {
        let palette = design.palette
        if cameraNote != nil || lastLine != nil {
            HStack(spacing: VoiceDesign.miniNoteGap) {
                if let cameraNote {
                    HStack(spacing: VoiceDesign.miniCameraGap) {
                        JarvisIcon(.videoFill)
                            .font(JarvisFont.font(size: VoiceDesign.miniCameraIcon))
                            .foregroundStyle(palette.accent)
                        Text(cameraNote).foregroundStyle(palette.ink)
                    }
                    .fixedSize()
                    if lastLine != nil {
                        Rectangle()
                            .fill(palette.lineStrong)
                            .frame(width: VoiceDesign.controlRingWidth, height: VoiceDesign.miniNoteDivider)
                    }
                }
                if let lastLine {
                    Text(lastLine)
                        .foregroundStyle(palette.inkMuted)
                        .truncationMode(.head)
                }
            }
            .font(JarvisFont.font(size: VoiceDesign.miniCaptionSize))
            .lineLimit(1)
        }
    }

    private var controls: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.scaled(VoiceDesign.miniRadius), style: .continuous)
        return HStack(spacing: VoiceDesign.miniGap) {
            Button(action: onRestore) {
                HStack(spacing: VoiceDesign.miniGap) {
                    JarvisIcon(.waveform)
                        .font(JarvisFont.font(size: VoiceDesign.miniMarkIcon, weight: .medium))
                        .foregroundStyle(palette.accentInk)
                        .frame(width: VoiceDesign.miniButton, height: VoiceDesign.miniButton)
                        .background(palette.accentSoft, in: Circle())
                    VStack(alignment: .leading, spacing: 0) {
                        stateLine
                        detailLine
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(JarvisVoiceLocalization.string(.restore)). \(model.statusText)")
            .accessibilityValue([cameraNote, lastLine].compactMap { $0 }.joined(separator: ". "))
            .accessibilityAddTraits(.isButton)
            .accessibilityIdentifier("voice.mini.restore")

            HStack(spacing: VoiceDesign.miniControlGap) {
                Button { Task { await model.toggleMute() } } label: {
                    JarvisIcon(model.isMuted ? .micSlashFill : .micFill)
                        .font(JarvisFont.font(size: VoiceDesign.miniButtonIcon, weight: .medium))
                        .frame(width: VoiceDesign.miniButton, height: VoiceDesign.miniButton)
                        .background(model.isMuted ? palette.fillSelected : palette.fillControl, in: Circle())
                        .overlay { Circle().strokeBorder(palette.lineStrong, lineWidth: VoiceDesign.controlRingWidth) }
                        .frame(minWidth: VoiceDesign.miniHitTarget, minHeight: VoiceDesign.miniHitTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!model.canUseControls)
                .opacity(model.canUseControls ? 1 : VoiceDesign.controlDisabledOpacity)
                .accessibilityLabel(JarvisVoiceLocalization.string(model.isMuted ? .unmute : .mute))
                .accessibilityAddTraits(model.isMuted ? .isSelected : [])
                .accessibilityIdentifier("voice.mini.mic")

                Button { Task { await model.end() } } label: {
                    HStack(spacing: VoiceDesign.miniEndGap) {
                        JarvisIcon(.xmark).font(JarvisFont.font(size: VoiceDesign.miniButtonIcon, weight: .medium))
                        Text(JarvisVoiceLocalization.string(.end))
                            .font(JarvisFont.font(size: VoiceDesign.miniEndFontSize, weight: .medium))
                    }
                    .padding(.leading, VoiceDesign.miniEndLeading)
                    .padding(.trailing, VoiceDesign.miniEndTrailing)
                    .frame(height: VoiceDesign.miniButton)
                    .background(palette.fillControl, in: Capsule())
                    .overlay { Capsule().strokeBorder(palette.lineStrong, lineWidth: VoiceDesign.controlRingWidth) }
                    .padding(.horizontal, -VoiceDesign.miniHitOverhang)
                    .frame(minHeight: VoiceDesign.miniHitTarget)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!model.canEnd)
                .accessibilityLabel(JarvisVoiceLocalization.string(.end))
                .accessibilityIdentifier("voice.mini.end")
            }
            .padding(.horizontal, VoiceDesign.miniHitOverhang)
        }
        .foregroundStyle(palette.ink)
        .padding(.leading, VoiceDesign.miniPaddingLeading)
        .padding(.trailing, VoiceDesign.miniPaddingTrailing)
        .padding(.vertical, VoiceDesign.miniPaddingVertical)
        .frame(minHeight: VoiceDesign.miniHeight)
        .background { JarvisFloatingFill(shape: shape) }
        .overlay {
            shape.strokeBorder(palette.lineStrong, lineWidth: VoiceDesign.controlRingWidth)
            shape.strokeBorder(palette.accent.opacity(VoiceDesign.miniRing), lineWidth: VoiceDesign.controlRingWidth)
        }
        .shadow(color: palette.shadowFloat, radius: VoiceDesign.miniShadowRadius, y: VoiceDesign.miniShadowY)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("voice.mini")
    }

    /// The state in words with its looping icon (a plain dot when muted or stopped), and the call's time.
    private var stateLine: some View {
        let palette = design.palette
        return HStack(spacing: VoiceDesign.miniStateGap) {
            if model.showsWorking {
                JarvisToolActivityIcon(kind: .generic, status: .running)
            } else if let kind = JarvisLiveIcon.Kind.voice(model.voiceState, isAudioReady: model.isAudioReady,
                                                            isMuted: model.isMuted) {
                JarvisLiveIcon(kind: kind, size: VoiceDesign.miniLiveIcon, isAnimated: !model.isPreview)
            } else {
                Circle().fill(model.isMuted ? palette.caution : palette.inkFaint)
                    .frame(width: VoiceDesign.stateDot, height: VoiceDesign.stateDot)
            }
            Text(model.statusText)
                .font(JarvisFont.font(size: VoiceDesign.miniStateSize, weight: .semibold))
                .lineLimit(1)
            if let started = model.sessionStartedAt {
                TimelineView(.periodic(from: started, by: 1)) { context in
                    Text(Self.clock(from: started, to: context.date))
                        .font(JarvisFont.font(size: VoiceDesign.miniTimeSize))
                        .monospacedDigit()
                        .foregroundStyle(palette.inkFaint)
                }
            }
        }
    }

    /// The call's time as `02:14`, or `1:02:14` past an hour.
    static func clock(from start: Date, to now: Date) -> String {
        let seconds = max(0, Int(now.timeIntervalSince(start)))
        let minutes = String(format: "%02d:%02d", seconds / 60 % 60, seconds % 60)
        return seconds >= 3600 ? "\(seconds / 3600):\(minutes)" : minutes
    }
}

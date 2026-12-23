import AVFoundation
import JarvisCore
import LivePeerPrototype
import ReplayKit
import SwiftUI
import UIKit

enum VoiceScreenMetrics {
    static let voiceControlBottomInset: CGFloat = 24
    static let voiceVerticalSwipeDistance: CGFloat = 32
    static let voicePanelEdgeInset: CGFloat = 14
    static let panelMotion: Animation = .smooth(duration: 0.55)
    /// The live video and the photo window grow into the window slot in 420 ms.
    static let videoMotion: Animation = .smooth(duration: 0.42)
    static let voiceVideoFrameInset: CGFloat = 12
    static let voiceVideoEntranceScale: CGFloat = 0.92
    static let voiceMinimizeSpringResponse: CGFloat = 0.38
    static let voiceMinimizeSpringDamping: CGFloat = 0.9
    /// The stage's own coordinate space, so the footer's top edge is measured where the stage ends.
    static let stageSpace = "voice.stage"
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

    @State private var showsCameraScreen = false
    @State private var videoExpanded = false
    @State private var previewPosition = VoiceVideoPreviewPosition.topRight
    @State private var previewAspect: Double?
    @State private var screenSharePickerToken = 0
    @State private var screenShareProblem: String?
    @State private var expandedWindow = false
    @State private var windowPresent = false
    @State private var showsPlus = false
    @State private var hasEntered = false
    /// The control row's measured block (its gap above, the row and its margin to the bottom safe area), so the
    /// stage, captions included, ends above it at any text size (#2436).
    @State private var controlsBlock: CGFloat?
    /// The height a short window needs, so the stage closes up around it; nil while a window fills its slot.
    @State private var windowContentHeight: CGFloat?
    /// The state line as laid out, taller at large text, so the window under it never overlaps it.
    @State private var stateLineHeight: CGFloat?
    @State private var typedFocused = false
    /// Where the keyboard's top edge is on the screen while it is up; nil while it is down. The stage packs into the
    /// room above the typed composer only then.
    @State private var keyboardTop: CGFloat?
    /// The footer's bottom edge on the screen and its top edge in the stage, after any lift, so the stage and the
    /// lift both follow where the footer really is.
    @State private var footerBottom: CGFloat = 0
    @State private var footerTop: CGFloat?
    /// The caption words already dropped in under the camera, kept while the preview changes size.
    @State private var captionCascade = VoiceCaptionCascadeStore()
    @ScaledMetric(relativeTo: .body) private var scaledCaptionOlderSize = JarvisFont.readable(VoiceDesign.captionOlderSize)
    @ScaledMetric(relativeTo: .body) private var scaledCaptionCurrentSize = JarvisFont.readable(VoiceDesign.captionCurrentSize)

    var body: some View {
        GeometryReader { geometry in
            let insets = geometry.safeAreaInsets
            let size = geometry.size
            let fitted = stageLayout(size: size, insets: insets)
            let packed = keyboardTop != nil
            let layout = packed ? keyboardStageLayout(size: size, insets: insets) : fitted
            let lift = CGFloat(VoiceKeyboardLayout.footerLift(
                footerBottom: Double(footerBottom), keyboardTop: keyboardTop.map(Double.init)
            ))
            ZStack(alignment: .top) {
                // The control row is the stage's floating footer (`jarvisPageFooter`, the bottom inset pages use
                // for floating controls): the orb, captions and windows lay out in the height above it. The stage
                // is an overlay on a base that takes the room the footer leaves, so a stage taller than that room
                // runs on under the footer instead of pushing the footer, the typed composer and Send down.
                Color.clear.overlay(alignment: .top) {
                    stage(layout: layout, fitted: fitted, hidesWindows: packed && !expandedWindow, size: size, insets: insets)
                }
                .jarvisPageFooter {
                    // Its own view (see `VoiceFooter`): built inline, the footer's builders ran inside this body.
                    VoiceFooter(
                        model: model,
                        language: language,
                        fixtureMode: fixtureMode,
                        allowsCaptionsToggle: allowsFixtureCaptionsToggle,
                        bottomInset: insets.bottom,
                        hasEntered: hasEntered,
                        isTypedFocused: $typedFocused,
                        showsPlus: $showsPlus,
                        expandedWindow: $expandedWindow,
                        onEnd: endVoice,
                        isOnPicture: showsFullScreenVideo,
                        isCompact: isCameraLayout
                    )
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { controlsBlock = $0 }
                    // Whatever of the footer the keyboard covers, so Send and the field are never under it.
                    .padding(.bottom, lift)
                    .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).maxY } action: { footerBottom = $0 }
                    .onGeometryChange(for: CGFloat.self) {
                        $0.frame(in: .named(VoiceScreenMetrics.stageSpace)).minY
                    } action: { footerTop = $0 }
                }
                if videoMode == .small {
                    VoiceVideoTile(
                        session: model.camera?.session,
                        feed: model.liveCameraPreviewFeed,
                        isPaused: model.isCameraInterrupted,
                        canSwitch: canSwitchVideo,
                        area: size,
                        bottomClearance: controlsTopClearance(insets: insets, size: size),
                        position: $previewPosition,
                        pictureAspect: $previewAspect,
                        onExpand: {
                            typedFocused = false
                            videoExpanded = true
                        },
                        onStop: stopVideo,
                        onSwitch: switchVideo,
                        onHidePreview: hideVideoPreview
                    )
                    .transition(videoTransition)
                }
                if showsFullScreenVideo {
                    fullScreenVideoControls
                        .frame(
                            height: max(0, size.height - controlsTopClearance(insets: insets, size: size)),
                            alignment: .bottom
                        )
                        .transition(.opacity)
                }
                // Above the preview, which can be dragged over the sheet's place.
                if showsPlus && model.callModel != .live {
                    plusLayer
                        .transition(plusTransition)
                }
            }
            .frame(width: size.width, height: size.height)
            .coordinateSpace(name: VoiceScreenMetrics.stageSpace)
            .jarvisAnimation(VoiceDesign.fadeAnimation, value: showsPlus)
            .jarvisAnimation(VoiceDesign.fadeAnimation, value: packed)
            .jarvisAnimation(VoiceScreenMetrics.videoMotion, value: videoMode)
            .jarvisAnimation(VoiceScreenMetrics.videoMotion, value: model.sharedPhoto != nil)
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
                        isPaused: model.isCameraInterrupted
                    )
                    .transition(.opacity)
                }
            }
            .jarvisAnimation(VoiceScreenMetrics.videoMotion, value: videoMode)
        }
        .toolbar(.hidden, for: .navigationBar)
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillChangeFrameNotification)) { note in
            keyboardTop = Self.keyboardTop(from: note)
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
            keyboardTop = nil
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
            if !enabled { videoExpanded = false }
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

    /// The stage uses the height down to the controls, so a tall phone shows no empty band above them, and closes up
    /// around a short window instead of leaving a gap under it. The camera and photo windows fill their slot, and the
    /// small camera preview at the top keeps the orb under it.
    private func stageLayout(size: CGSize, insets: EdgeInsets) -> VoiceStageLayout {
        if let previewBottom = topPreviewBottom(size: size, insets: insets) {
            return .underPreview(
                previewBottom: previewBottom,
                availableHeight: Double(
                    size.height - controlsTopClearance(insets: insets, size: size) - VoiceDesign.columnTopInset
                ),
                maximumOrbDiameter: Double(size.width - 2 * VoiceDesign.columnSideInset),
                stateLineHeight: stateLineHeight.map(Double.init) ?? VoiceStageLayout.stateHeight,
                compactCaptionsMinimumHeight: compactCaptionsMinimumHeight
            )
        }
        let fillsSlot = showsVideoWindow || photoWindowData != nil
        return .fitting(
            hasWindow: windowPresent || fillsSlot,
            captionsVisible: model.isCaptionsEnabled,
            availableHeight: Double(
                size.height - controlsTopClearance(insets: insets, size: size) - VoiceDesign.columnTopInset
            ),
            maximumOrbDiameter: Double(size.width - 2 * VoiceDesign.columnSideInset),
            windowContentHeight: windowPresent && !fillsSlot ? windowContentHeight.map(Double.init) : nil,
            stateLineHeight: stateLineHeight.map(Double.init) ?? VoiceStageLayout.stateHeight,
            compactCaptionsMinimumHeight: compactCaptionsMinimumHeight
        )
    }

    /// Where the small preview ends while it sits at the top of the stage and no window or keyboard takes the room.
    private func topPreviewBottom(size: CGSize, insets: EdgeInsets) -> Double? {
        guard videoMode == .small, keyboardTop == nil, !windowPresent, photoWindowData == nil,
              previewPosition.y < VoiceDesign.cameraPreviewTopBand else { return nil }
        let preview = VoiceVideoPreviewLayout(
            areaWidth: Double(size.width), areaHeight: Double(size.height),
            bottomClearance: Double(controlsTopClearance(insets: insets, size: size)),
            pictureAspect: model.liveCameraPreviewFeed == nil ? nil : previewAspect
        )
        return preview.center(at: previewPosition).y + preview.height / 2
    }

    /// While the keyboard is up the orb, state line and captions pack into the room above the typed composer, so the
    /// field and Send keep it. The windows give way until the keyboard is put away.
    private func keyboardStageLayout(size: CGSize, insets: EdgeInsets) -> VoiceStageLayout {
        .compact(
            captionsVisible: model.isCaptionsEnabled && !isError,
            availableHeight: Double(
                size.height - controlsTopClearance(insets: insets, size: size) - VoiceDesign.columnTopInset
            ),
            maximumOrbDiameter: Double(size.width - 2 * VoiceDesign.columnSideInset),
            stateLineHeight: stateLineHeight.map(Double.init) ?? VoiceStageLayout.stateHeight,
            compactCaptionsMinimumHeight: compactCaptionsMinimumHeight
        )
    }

    /// The keyboard's top edge in screen points from a frame-change notification, nil once it is down.
    private static func keyboardTop(from note: Notification) -> CGFloat? {
        guard let frame = (note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue else {
            return nil
        }
        let screen = note.object as? UIScreen
        let screenHeight = screen?.bounds.height ?? UIApplication.shared.connectedScenes
            .compactMap { ($0 as? UIWindowScene)?.screen.bounds.height }.first
        guard let screenHeight else { return nil }
        return VoiceKeyboardLayout.keyboardTop(
            endFrameMinY: Double(frame.minY), screenHeight: Double(screenHeight)
        ).map { CGFloat($0) }
    }

    /// The orb, captions and windows. With the keyboard up the windows are kept (their state survives) but not shown,
    /// and a tap or a swipe down on the stage puts the keyboard away instead of minimising the call.
    private func stage(
        layout: VoiceStageLayout, fitted: VoiceStageLayout, hidesWindows: Bool, size: CGSize, insets: EdgeInsets
    ) -> some View {
        ZStack(alignment: .top) {
            column(layout: layout, size: size)
                .modifier(VoiceStageHidden(isHidden: showsFullScreenVideo))
            keyboardDismissLayer
            windowLayer(layout: fitted, size: size, insets: insets)
                .modifier(VoiceStageHidden(isHidden: hidesWindows || showsFullScreenVideo))
            videoWindowLayer(layout: fitted)
                .modifier(VoiceStageHidden(isHidden: hidesWindows || showsFullScreenVideo))
        }
    }

    /// Over the stage while the field has the keyboard: any tap, and a swipe down, only puts the keyboard away. The
    /// draft stays, nothing is sent and the call goes on; the stage's own gestures wait until the keyboard is down.
    @ViewBuilder
    private var keyboardDismissLayer: some View {
        if typedFocused {
            Color.clear
                .contentShape(Rectangle())
                .onTapGesture { typedFocused = false }
                .gesture(
                    DragGesture(minimumDistance: VoiceScreenMetrics.voiceVerticalSwipeDistance)
                        .onEnded { value in
                            let direction = VoiceVerticalSwipe(
                                translation: value.translation,
                                minimumDistance: VoiceScreenMetrics.voiceVerticalSwipeDistance
                            )
                            if direction == .down { typedFocused = false }
                        }
                )
                .accessibilityHidden(true)
        }
    }

    // MARK: Video

    private var videoMode: VoiceVideoMode {
        if model.showsConnectionRecovery { return .none }
        // A call that ended or failed keeps its message and Start voice again in view, with the preview small.
        let running: VoiceVideoMode = videoExpanded && !isError ? .expanded : .small
        // A Live call shows the video it is sending, unless Dan put it away. Its camera notes are the source notice.
        if model.callModel == .live {
            guard model.liveCameraPreviewFeed != nil, !model.isLivePreviewHidden else { return .none }
            return running
        }
        if model.isCameraStarting { return .starting }
        if model.cameraPermissionDenied { return .refused }
        if model.cameraUnavailable { return .unavailable }
        if model.isCameraEnabled { return running }
        return .none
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
            onHidePreview: hideVideoPreview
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

    /// Only a Live call can put its preview away while the camera goes on.
    private var hideVideoPreview: (() -> Void)? {
        guard model.callModel == .live else { return nil }
        return { model.hideLivePreview() }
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
    private func videoWindowLayer(layout: VoiceStageLayout) -> some View {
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
                        VoicePhotoWindow(photo: photo, isSent: model.photoIsSent, onClose: { model.closePhoto() })
                    }
                }
            }
            .frame(height: CGFloat(layout.windowHeight))
            .padding(.horizontal, VoiceScreenMetrics.voiceVideoFrameInset)
            .padding(.top, CGFloat(layout.windowTop))
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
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
        guard !fixtureMode, model.claimAutomaticStart(isCovered: covered) else { return }
        if model.voiceState.canStartSession, !model.skipsAutomaticStart {
            #if targetEnvironment(simulator)
            if ProcessInfo.processInfo.arguments.contains("--screenshot-voice-activity-fixture") { return }
            #endif
            // The panel shows what Jarvis presents during this session, never what was open before it.
            await startVoice()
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

    /// The orb grows out of the Voice button; the controls come up last. Reduce Motion and fixtures skip it.
    private func enter() {
        guard !hasEntered else { return }
        if fixtureMode || reduceMotion {
            hasEntered = true
        } else {
            JarvisMotion.animate(VoiceDesign.entranceAnimation, profileScale: theme.motion.scale,
                                 reduceMotion: reduceMotion) { hasEntered = true }
        }
    }

    private func entranceOffset(orbCenterY: CGFloat, size: CGSize) -> CGSize {
        guard !hasEntered else { return .zero }
        return CGSize(
            width: size.width / 2 - VoiceDesign.entranceButtonInset,
            height: size.height - VoiceDesign.entranceButtonBottom - orbCenterY
        )
    }

    // MARK: Layers

    private func column(layout: VoiceStageLayout, size: CGSize) -> some View {
        let orbCenterY = VoiceDesign.columnTopInset + CGFloat(layout.orbTopMargin) + CGFloat(layout.orbDiameter) / 2
        let dimmed = showsPlus && model.callModel != .live
        return VStack(spacing: VoiceDesign.columnGap) {
            VoiceOrbView(model: model, diameter: CGFloat(layout.orbDiameter), isPaused: orbIsPaused)
                .opacity(dimmed ? VoiceDesign.sheetDimmedOpacity : layout.orbOpacity)
                .blur(radius: CGFloat(layout.orbBlur))
                .padding(.top, CGFloat(layout.orbTopMargin))
                .padding(.bottom, CGFloat(layout.orbBottomMargin))
                .scaleEffect(hasEntered ? 1 : VoiceDesign.entranceScale)
                .offset(entranceOffset(orbCenterY: orbCenterY, size: size))
                .gesture(minimizeGesture)
                .accessibilityElement()
                .accessibilityLabel(voice(.orb))
                .jarvisAnimation(VoiceDesign.stageAnimation, value: layout)
                .jarvisAnimation(VoiceDesign.entranceAnimation, value: hasEntered)

            // The state line, captions and any message keep the standard gap, so a large caption never touches the
            // state line (#2449).
            VStack(spacing: theme.spacing.medium) {
                stateLine(cameraNote: columnCameraNote, style: isCameraLayout ? .plain : .detailed)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { stateLineHeight = $0 }
                .opacity(dimmed ? VoiceDesign.sheetDimmedOpacity : 1)
                .contentShape(Rectangle())
                .gesture(minimizeGesture)
                .modifier(VoiceMinimizeAction(
                    isEnabled: model.isSessionActive && !model.showsConnectionRecovery,
                    action: minimizeVoice
                ))

                // Over the full screen video the captions and messages are drawn there, never twice.
                if showsCaptionsArea && layout.showsCaptions && !showsFullScreenVideo {
                    Group {
                        if isCameraLayout {
                            VoiceCameraCaptions(model: model, cascade: captionCascade)
                                .frame(minHeight: CGFloat(compactCaptionsMinimumHeight), maxHeight: .infinity)
                        } else {
                            VoiceCaptionsView(
                                model: model,
                                isCompactForWindow: windowPresent || keyboardTop != nil,
                                compactMinHeight: CGFloat(compactCaptionsMinimumHeight)
                            )
                        }
                    }
                    .opacity(isReconnecting ? VoiceDesign.captionsReconnectingOpacity : 1)
                    .transition(.opacity)
                }

                if !showsFullScreenVideo { message }
            }
        }
        .padding(.top, VoiceDesign.columnTopInset)
        .padding(.horizontal, VoiceDesign.columnSideInset)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .opacity(expandedWindow ? 0 : 1)
        .allowsHitTesting(!expandedWindow)
        .accessibilityHidden(expandedWindow)
        .jarvisAnimation(VoiceDesign.fadeAnimation, value: expandedWindow)
        .jarvisAnimation(VoiceDesign.fadeAnimation, value: showsCaptionsArea)
        .jarvisAnimation(VoiceDesign.fadeAnimation, value: layout.showsCaptions)
    }

    /// The video is on screen, so the camera layout only says when it is paused. A Live preview put away still says
    /// that the camera is on.
    private var columnCameraNote: String? {
        if isCameraLayout { return model.isCameraInterrupted ? voice(.videoPaused) : nil }
        guard model.isCameraEnabled || model.isCameraStarting || model.liveShowsCamera else { return nil }
        return voice(model.isCameraInterrupted ? .videoPaused : .videoOn)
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
        if model.liveCameraPreviewFeed != nil && model.isLivePreviewHidden {
            JarvisLabelledButton(
                title: LiveVoiceCopy.showPreview, systemImage: "video", identifier: "voice.video.show", isCompact: true
            ) {
                model.showLivePreview()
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
    private func windowLayer(layout: VoiceStageLayout, size: CGSize, insets: EdgeInsets) -> some View {
        if let workspaceRuntime {
            let controlsBlock = controlsTopClearance(insets: insets, size: size)
            let maximum = expandedWindow
                ? max(0, size.height - controlsBlock) : CGFloat(layout.windowHeight)
            VStack(spacing: 0) {
                VoiceContentSlot(
                    runtime: workspaceRuntime,
                    language: language,
                    maximumHeight: maximum,
                    allowsPreviousResult: !isError && model.hasActiveToolWork,
                    isPresent: $windowPresent,
                    isExpanded: $expandedWindow,
                    contentHeight: $windowContentHeight
                )
                Spacer(minLength: 0)
            }
            .padding(.top, expandedWindow ? 0 : CGFloat(layout.windowTop))
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            .jarvisAnimation(VoiceScreenMetrics.panelMotion, value: expandedWindow)
            .jarvisAnimation(VoiceDesign.stageAnimation, value: layout)
        }
    }

    /// From the bottom of the stage to the top of the control row, plus the gap above it: the measured footer once it
    /// is laid out, its drawn size before. While the keyboard is up it is the footer's measured top instead, which
    /// follows the footer wherever the keyboard leaves it.
    private func controlsTopClearance(insets: EdgeInsets, size: CGSize) -> CGFloat {
        if keyboardTop != nil, let footerTop { return max(0, size.height - footerTop) }
        return controlsBlock
            ?? max(0, VoiceDesign.controlBottom - insets.bottom) + VoiceDesign.controlSize + VoiceDesign.controlGap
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
        rows.append(VoicePlusRow(
            id: "photo", title: voice(.camera), systemImage: "camera", isDisabled: model.visualInputUnavailable
        ) {
            showsCameraScreen = true
        })
        if model.isScreenSharing {
            rows.append(VoicePlusRow(id: "share", title: voice(.stopSharing), systemImage: "stop.circle") {
                model.requestStopScreenSharing()
            })
        } else {
            rows.append(VoicePlusRow(
                id: "share", title: voice(.shareScreen), systemImage: "rectangle.on.rectangle",
                isDisabled: model.visualInputUnavailable
            ) {
                if VoiceBroadcastExtension.isInstalled {
                    screenSharePickerToken += 1
                } else {
                    screenShareProblem = voice(.screenShareUnavailable)
                }
            })
        }
        rows.append(VoicePlusRow(
            id: "video",
            title: voice(model.isCameraEnabled ? .disableVideo : .enableVideo),
            systemImage: model.isCameraEnabled ? "video.slash" : "video",
            isDisabled: model.visualInputUnavailable
        ) {
            Task {
                if model.isCameraEnabled { await model.stopCamera() } else { await model.startCamera() }
            }
        })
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
/// and offers Start voice again (which opens the voice screen). It stays until the owner acts or starts a new call.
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
                }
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

/// A Live call that opened has ended, by Dan's End, by leaving the app or by the host: its usage can be checked from
/// Chat, Home or any page, without starting Voice again. It stays until the usage page is opened, Dan closes it, a new
/// call starts, or the account changes. A call the host ended while it was minimised has its own notice first.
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
                onDismiss: { model.dismissLiveUsageCheck() }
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
    @Environment(\.colorScheme) private var colorScheme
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

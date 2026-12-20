import AVFoundation
import JarvisCore
import ReplayKit
import SwiftUI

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

    @State private var showsCameraScreen = false
    @State private var videoExpanded = false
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
    @ScaledMetric(relativeTo: .body) private var scaledCaptionOlderSize = JarvisFont.readable(VoiceDesign.captionOlderSize)
    @ScaledMetric(relativeTo: .body) private var scaledCaptionCurrentSize = JarvisFont.readable(VoiceDesign.captionCurrentSize)

    var body: some View {
        GeometryReader { geometry in
            let insets = geometry.safeAreaInsets
            let size = geometry.size
            let layout = stageLayout(size: size, insets: insets)
            ZStack(alignment: .top) {
                // The control row is the stage's floating footer (`jarvisPageFooter`, the bottom inset pages use
                // for floating controls): the orb, captions and windows lay out in the height above it.
                ZStack(alignment: .top) {
                    column(layout: layout, size: size)
                    windowLayer(layout: layout, size: size, insets: insets)
                    videoWindowLayer(layout: layout)
                }
                .jarvisPageFooter {
                    VStack(spacing: 0) {
                        typedComposer
                        controlsLayer(insets: insets)
                    }
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { controlsBlock = $0 }
                }
                if showsPlus {
                    plusLayer
                        .transition(plusTransition)
                }
                if videoMode == .small {
                    VoiceVideoTile(
                        session: model.camera?.session,
                        isPaused: model.isCameraInterrupted,
                        canSwitch: model.canSwitchCamera,
                        area: size,
                        bottomClearance: controlsTopClearance(insets: insets),
                        onExpand: { videoExpanded = true },
                        onStop: { Task { await model.stopCamera() } },
                        onSwitch: { model.switchCamera() }
                    )
                    .transition(videoTransition)
                }
            }
            .frame(width: size.width, height: size.height)
            .jarvisAnimation(VoiceDesign.fadeAnimation, value: showsPlus)
            .jarvisAnimation(VoiceScreenMetrics.videoMotion, value: videoMode)
            .jarvisAnimation(VoiceScreenMetrics.videoMotion, value: model.sharedPhoto != nil)
        }
        .toolbar(.hidden, for: .navigationBar)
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
        .onDisappear { model.startsWithCamera = false }
        .task {
            if !fixtureMode, model.voiceState.canStartSession, !model.skipsAutomaticStart {
                #if targetEnvironment(simulator)
                if ProcessInfo.processInfo.arguments.contains("--screenshot-voice-activity-fixture") { return }
                #endif
                // The panel shows what Jarvis presents during this session, never what was open before it.
                await startVoice()
            }
            if !fixtureMode, model.startsWithCamera {
                model.startsWithCamera = false
                await model.startCamera()
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if !fixtureMode, phase == .active {
                model.refreshCameraPermissionState()
                Task { await model.retryIfNeeded() }
            }
        }
        .onChange(of: model.isCameraEnabled) { _, enabled in
            if !enabled { videoExpanded = false }
        }
        .onChange(of: model.offersTyping) { _, offered in
            if !offered { typedFocused = false }
        }
        .fullScreenCover(isPresented: $showsCameraScreen, onDismiss: { model.refreshCameraPosition() }) {
            JarvisCameraScreen(
                sharedCapture: model.isCameraEnabled ? model.camera : nil,
                sharedInterrupted: model.isCameraInterrupted
            ) { photo in
                model.attachPhoto(photo)
            }
        }
        .background {
            VoiceSystemBroadcastPicker(
                accessibilityLabel: JarvisVoiceLocalization.string(.broadcastPicker),
                presentationToken: screenSharePickerToken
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
        model.voiceState == .failed || model.microphoneDenied || model.signInRequired
    }

    private var isReconnecting: Bool {
        if case .reconnecting = model.voiceState { return true }
        return false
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
    /// around a short window instead of leaving a gap under it. The camera and photo windows fill their slot.
    private func stageLayout(size: CGSize, insets: EdgeInsets) -> VoiceStageLayout {
        let fillsSlot = showsVideoWindow || photoWindowData != nil
        return .fitting(
            hasWindow: windowPresent || fillsSlot,
            captionsVisible: model.isCaptionsEnabled,
            availableHeight: Double(size.height - controlsTopClearance(insets: insets) - VoiceDesign.columnTopInset),
            maximumOrbDiameter: Double(size.width - 2 * VoiceDesign.columnSideInset),
            windowContentHeight: windowPresent && !fillsSlot ? windowContentHeight.map(Double.init) : nil,
            stateLineHeight: stateLineHeight.map(Double.init) ?? VoiceStageLayout.stateHeight,
            compactCaptionsMinimumHeight: compactCaptionsMinimumHeight
        )
    }

    // MARK: Video

    private var videoMode: VoiceVideoMode {
        if model.showsConnectionRecovery { return .none }
        if model.isCameraStarting { return .starting }
        if model.cameraPermissionDenied { return .refused }
        if model.cameraUnavailable { return .unavailable }
        if model.isCameraEnabled { return videoExpanded ? .expanded : .small }
        return .none
    }

    /// The expanded video and the starting, refused and unavailable messages stand in the window slot.
    private var showsVideoWindow: Bool {
        switch videoMode {
        case .expanded, .starting, .refused, .unavailable: true
        case .none, .small: false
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
                case .expanded:
                    VoiceVideoFrame(
                        session: model.camera?.session,
                        isPaused: model.isCameraInterrupted,
                        canSwitch: model.canSwitchCamera,
                        hasTorch: model.hasTorch,
                        isTorchOn: model.isTorchOn,
                        onSwitch: { model.switchCamera() },
                        onTorch: { model.toggleTorch() },
                        onSmaller: { videoExpanded = false },
                        onStop: { Task { await model.stopCamera() } }
                    )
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
                case .none, .small:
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
        isCovered || expandedWindow || showsCameraScreen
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
        if isError { return .critical }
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
        let dimmed = showsPlus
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
                VoiceStateLine(
                    text: stateText,
                    detail: stateDetail,
                    sharing: model.isScreenSharing ? voice(.sharingScreen) : nil,
                    cameraNote: model.isCameraEnabled || model.isCameraStarting
                        ? voice(model.isCameraInterrupted ? .videoPaused : .videoOn) : nil,
                    tone: stateTone,
                    isWaiting: !fixtureMode && (model.voiceState == .thinking || model.showsWorking),
                    live: isError ? nil : JarvisLiveIcon.Kind.voice(model.voiceState, isAudioReady: model.isAudioReady,
                                                                   isMuted: model.isMuted),
                    isWorking: !isError && model.showsWorking,
                    isAnimated: !fixtureMode
                )
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { stateLineHeight = $0 }
                .opacity(dimmed ? VoiceDesign.sheetDimmedOpacity : 1)
                .contentShape(Rectangle())
                .gesture(minimizeGesture)
                .modifier(VoiceMinimizeAction(
                    isEnabled: model.isSessionActive && !model.showsConnectionRecovery,
                    action: minimizeVoice
                ))

                if showsCaptionsArea {
                    VoiceCaptionsView(
                        model: model,
                        isCompactForWindow: windowPresent,
                        compactMinHeight: CGFloat(compactCaptionsMinimumHeight)
                    )
                        .opacity(isReconnecting ? VoiceDesign.captionsReconnectingOpacity : 1)
                        .transition(.opacity)
                }

                message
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
    }

    @ViewBuilder
    private var message: some View {
        if isError {
            VoiceMessageBox(
                tone: .critical,
                text: model.errorMessage ?? voice(.microphoneUnavailable),
                actionTitle: errorActionTitle,
                actionIdentifier: "voice.restart",
                action: errorAction
            )
        } else if let errorMessage = model.errorMessage {
            VoiceMessageBox(tone: .critical, text: errorMessage)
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

    private var errorActionTitle: String? {
        if model.microphoneDenied { return voice(.openSettings) }
        if model.signInRequired { return nil }
        return voice(.startVoiceAgain)
    }

    private var errorAction: (() -> Void)? {
        if model.signInRequired { return nil }
        if model.microphoneDenied { return { model.openSettings() } }
        return { Task { await startVoice() } }
    }

    @ViewBuilder
    private func windowLayer(layout: VoiceStageLayout, size: CGSize, insets: EdgeInsets) -> some View {
        if let workspaceRuntime {
            let controlsBlock = controlsTopClearance(insets: insets)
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

    /// From the bottom of the safe area to the top of the control row, plus the gap above it: the measured footer
    /// once it is laid out, its drawn size before.
    private func controlsTopClearance(insets: EdgeInsets) -> CGFloat {
        controlsBlock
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

    /// The shared composer, above the control row, once the relay offers typing on this call. It is the Home and
    /// Chat composer, so a typed message and Send look and behave as they do there. Nothing here touches the
    /// microphone, mute or screen context; the model sends the draft into the live call.
    @ViewBuilder
    private var typedComposer: some View {
        if model.offersTyping {
            let draft = Binding(get: { model.typedDraft }, set: { model.typedDraft = $0 })
            let hasText = !model.typedDraft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            JarvisComposerBar(
                placeholder: voice(.typedPlaceholder),
                draft: draft,
                isFocused: $typedFocused,
                inputIdentifier: "voice.input",
                rimState: model.typedInput.isSending ? .thinking : (hasText ? .typing : .idle),
                isRimAnimated: !fixtureMode,
                onSubmit: { model.sendTypedMessage() },
                header: { EmptyView() },
                leading: { EmptyView() },
                actions: {
                    JarvisComposerTrailingButton(
                        slot: .send,
                        title: voice(.typedSend),
                        identifier: "voice.send",
                        isDisabled: !model.canSendTyped,
                        isBusy: model.typedInput.isSending,
                        action: { model.sendTypedMessage() }
                    )
                },
                notices: { typedNotice }
            )
        }
    }

    @ViewBuilder
    private var typedNotice: some View {
        if let notice = model.typedInput.notice {
            JarvisFailureNotice(
                title: voice(notice.localizationKey),
                actionTitle: JarvisChatLocalization.string(.dismiss, language: language),
                action: { model.dismissTypedNotice() }
            )
            .accessibilityIdentifier("voice.typedNotice")
            .accessibilityAddTraits(.updatesFrequently)
        }
        if model.typedReconnecting {
            // Send is off while the call reconnects; say so instead of leaving a dead button.
            JarvisNote(title: voice(.typedReconnecting))
                .accessibilityIdentifier("voice.typedReconnecting")
        }
    }

    private func controlsLayer(insets: EdgeInsets) -> some View {
        let live = model.controlsLookLive
        let dimmed = showsPlus
        return HStack(spacing: VoiceDesign.controlGap) {
            VoiceRoundButton(
                title: JarvisNotesLocalization.string(
                    model.isCaptionsEnabled ? .voiceHideCaptions : .voiceShowCaptions, language: language
                ),
                text: "CC",
                tone: model.isCaptionsEnabled ? .on : .normal,
                isEnabled: live,
                identifier: "voice.captions"
            ) {
                if !model.isCaptionsEnabled && expandedWindow {
                    expandedWindow = false
                }
                model.toggleCaptions()
            }
            .opacity(dimmed ? VoiceDesign.sheetDimmedOpacity : 1)
            .allowsHitTesting(!fixtureMode || allowsFixtureCaptionsToggle)

            VoiceRoundButton(
                title: voice(model.isMuted ? .unmute : .mute),
                systemImage: model.isMuted ? "mic.slash.fill" : "mic.fill",
                tone: model.isMuted ? .caution : .normal,
                isEnabled: live,
                identifier: "voice.mic"
            ) { Task { await model.toggleMute() } }
            .allowsHitTesting(!fixtureMode)

            VoiceRoundButton(
                title: voice(.add),
                systemImage: "plus",
                tone: showsPlus ? .on : .normal,
                isEnabled: live,
                identifier: "voice.add"
            ) { showsPlus.toggle() }
            .allowsHitTesting(!fixtureMode)

            VoiceEndButton(title: voice(.end), isEnabled: model.canEnd, action: endVoice)
                .allowsHitTesting(!fixtureMode)
        }
        .padding(.top, VoiceDesign.controlGap)
        .padding(.bottom, max(0, VoiceDesign.controlBottom - insets.bottom))
        // The page margin at the sides, so CC and End never reach the screen edges at large text (#2449).
        .padding(.horizontal, theme.spacing.large)
        .frame(maxWidth: .infinity)
        .offset(y: hasEntered ? 0 : VoiceDesign.controlsRise)
        .opacity(hasEntered ? 1 : 0)
        .jarvisAnimation(VoiceDesign.entranceAnimation.delay(VoiceDesign.entranceStagger), value: hasEntered)
        .accessibilityElement(children: .contain)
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
        guard model.isCameraEnabled || model.isCameraStarting else { return nil }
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
        .background(palette.surfaceRaised, in: shape)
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

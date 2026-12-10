import AVFoundation
import JarvisCore
import ReplayKit
import SwiftUI

enum VoiceScreenMetrics {
    static let voiceControlBottomInset: CGFloat = 24
    static let voiceVerticalSwipeDistance: CGFloat = 32
    static let voicePanelEdgeInset: CGFloat = 14
    static let panelMotion: Animation = .smooth(duration: 0.55)
    static let voiceCameraShadowOpacity: CGFloat = 0.18
    static let voiceCameraShadowRadius: CGFloat = 12
    static let voiceCameraShadowYOffset: CGFloat = 6
    /// The camera tile floats above the control row.
    static let voiceCameraTileControlClearance: CGFloat =
        VoiceDesign.controlBottom + VoiceDesign.controlSize + VoiceDesign.controlGap
    static let voiceCameraTileInset: CGFloat = 18
    static let voiceCameraTileWidth: CGFloat = 122
    static let voiceCameraTileHeight: CGFloat = 164
    static let voiceMinimizeSpringResponse: CGFloat = 0.38
    static let voiceMinimizeSpringDamping: CGFloat = 0.9
    static let voiceEndActionColor = Color.red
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

    @State private var cameraOffset: CGSize = .zero
    @State private var cameraDragOrigin: CGSize = .zero
    @State private var isDraggingCamera = false
    @State private var showsCameraViewfinder = false
    @State private var screenSharePickerToken = 0
    @State private var screenShareProblem: String?
    @State private var expandedWindow = false
    @State private var windowPresent = false
    @State private var showsPlus = false
    @State private var hasEntered = false

    var body: some View {
        GeometryReader { geometry in
            let insets = geometry.safeAreaInsets
            let size = geometry.size
            let layout = stageLayout
            ZStack(alignment: .top) {
                column(layout: layout, size: size)
                windowLayer(layout: layout, size: size, insets: insets)
                controlsLayer(insets: insets)
                if showsPlus {
                    plusLayer
                        .transition(plusTransition)
                }
                if !model.showsConnectionRecovery, let camera = model.camera, model.isCameraEnabled {
                    cameraTile(camera, in: size)
                }
            }
            .frame(width: size.width, height: size.height)
            .jarvisAnimation(VoiceDesign.fadeAnimation, value: showsPlus)
        }
        .toolbar(.hidden, for: .navigationBar)
        .onAppear {
            showsPlus = model.screenshotOpensPlus
            enter()
        }
        .task {
            if !fixtureMode, model.voiceState.canStartSession, !model.skipsAutomaticStart {
                #if targetEnvironment(simulator)
                if ProcessInfo.processInfo.arguments.contains("--screenshot-voice-activity-fixture") { return }
                #endif
                // The panel shows what Jarvis presents during this session, never what was open before it.
                await startVoice()
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if !fixtureMode, phase == .active {
                model.refreshCameraPermissionState()
                Task { await model.retryIfNeeded() }
            }
        }
        .sheet(isPresented: $showsCameraViewfinder, onDismiss: { model.endPhotoSession() }) {
            if let camera = model.camera {
                VoicePhotoViewfinder(camera: camera) {
                    model.capturePhotoForNextTurn()
                    showsCameraViewfinder = false
                }
                .jarvisSheetChrome(detents: [.large], dragIndicator: .visible)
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

    private var stageLayout: VoiceStageLayout {
        .make(hasWindow: windowPresent, captionsVisible: model.isCaptionsEnabled)
    }

    /// The orb holds still while something covers it: an expanded window or the camera sheet. A window that
    /// dims it leaves it moving.
    private var orbIsPaused: Bool {
        isCovered || expandedWindow || showsCameraViewfinder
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
            return voice(model.isMuted ? .microphoneMuted : .listening)
        case .thinking: return voice(model.isRunningTool ? .acting : .thinking)
        case .speaking: return voice(model.isRunningTool ? .acting : .speaking)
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

            VoiceStateLine(
                text: stateText,
                detail: stateDetail,
                sharing: model.isScreenSharing ? voice(.sharingScreen) : nil,
                tone: stateTone,
                isWaiting: !fixtureMode && model.voiceState == .thinking
            )
            .opacity(dimmed ? VoiceDesign.sheetDimmedOpacity : 1)
            .contentShape(Rectangle())
            .gesture(minimizeGesture)
            .modifier(VoiceMinimizeAction(
                isEnabled: model.isSessionActive && !model.showsConnectionRecovery,
                action: minimizeVoice
            ))

            if showsCaptionsArea {
                VoiceCaptionsView(model: model)
                    .opacity(isReconnecting ? VoiceDesign.captionsReconnectingOpacity : 1)
                    .transition(.opacity)
            }

            message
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
                    isPresent: $windowPresent,
                    isExpanded: $expandedWindow
                )
                Spacer(minLength: 0)
            }
            .padding(.top, expandedWindow ? 0 : CGFloat(layout.windowTop))
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            .jarvisAnimation(VoiceScreenMetrics.panelMotion, value: expandedWindow)
        }
    }

    /// From the bottom of the safe area to the top of the control row, plus the gap above it.
    private func controlsTopClearance(insets: EdgeInsets) -> CGFloat {
        max(0, VoiceDesign.controlBottom - insets.bottom) + VoiceDesign.controlSize + VoiceDesign.controlGap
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
            ) { model.toggleCaptions() }
            .opacity(dimmed ? VoiceDesign.sheetDimmedOpacity : 1)

            VoiceRoundButton(
                title: voice(model.isMuted ? .unmute : .mute),
                systemImage: model.isMuted ? "mic.slash.fill" : "mic.fill",
                tone: model.isMuted ? .caution : .normal,
                isEnabled: live,
                identifier: "voice.mic"
            ) { Task { await model.toggleMute() } }

            VoiceRoundButton(
                title: voice(.add),
                systemImage: "plus",
                tone: showsPlus ? .on : .normal,
                isEnabled: live,
                identifier: "voice.add"
            ) { showsPlus.toggle() }

            VoiceEndButton(title: voice(.end), isEnabled: model.canEnd, action: endVoice)
        }
        .padding(.bottom, max(0, VoiceDesign.controlBottom - insets.bottom))
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
        .allowsHitTesting(!fixtureMode)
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
        if model.cameraPermissionDenied {
            rows.append(VoicePlusRow(id: "cameraSettings", title: voice(.cameraSettings), systemImage: "gearshape") {
                model.openSettings()
            })
        }
        rows.append(VoicePlusRow(
            id: "photo", title: voice(.camera), systemImage: "camera", isDisabled: model.visualInputUnavailable
        ) {
            Task {
                if await model.beginPhotoSession() { showsCameraViewfinder = true }
            }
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
        rows.append(VoicePlusRow(
            id: "speaker", title: voice(.speaker),
            systemImage: model.isOnSpeaker ? "speaker.wave.3.fill" : "speaker.wave.1",
            isDisabled: !model.isAudioReady, isOn: model.isOnSpeaker
        ) {
            model.toggleSpeaker()
        })
        return rows
    }

    private func cameraTile(_ camera: VoiceCameraCapture, in size: CGSize) -> some View {
        let width = VoiceScreenMetrics.voiceCameraTileWidth
        let height = VoiceScreenMetrics.voiceCameraTileHeight
        let origin = CGPoint(
            x: size.width - width / 2 - VoiceScreenMetrics.voiceCameraTileInset,
            y: size.height - VoiceScreenMetrics.voiceCameraTileControlClearance - height / 2
        )
        return VoiceCameraPreview(session: camera.session)
            .frame(width: width, height: height)
            .clipShape(RoundedRectangle(cornerRadius: theme.radius.surface))
            .overlay(alignment: .topTrailing) {
                JarvisIconButton(
                    title: JarvisVoiceLocalization.string(.stopCamera),
                    systemImage: "xmark",
                    identifier: "voice.camera.stop"
                ) { Task { await model.stopCamera() } }
                .jarvisPadding(.compact)
            }
            .overlay(alignment: .bottomTrailing) {
                if model.photoIsReady {
                    JarvisIcon(.checkmarkCircleFill)
                        .font(.title3)
                        .foregroundStyle(.white)
                        .jarvisPadding(.compact)
                        .accessibilityLabel(JarvisVoiceLocalization.string(.photoReady))
                }
            }
            .shadow(
                color: .black.opacity(VoiceScreenMetrics.voiceCameraShadowOpacity),
                radius: VoiceScreenMetrics.voiceCameraShadowRadius,
                y: VoiceScreenMetrics.voiceCameraShadowYOffset
            )
            .position(
                x: min(max(origin.x + cameraOffset.width, width / 2), size.width - width / 2),
                y: min(max(origin.y + cameraOffset.height, height / 2), size.height - height / 2)
            )
            .onTapGesture { showsCameraViewfinder = true }
            .gesture(
                DragGesture(minimumDistance: JarvisSidebarMetrics.sidebarGestureMinimumDistance)
                    .onChanged { value in
                        if !isDraggingCamera {
                            isDraggingCamera = true
                            cameraDragOrigin = cameraOffset
                        }
                        let proposed = CGSize(
                            width: cameraDragOrigin.width + value.translation.width,
                            height: cameraDragOrigin.height + value.translation.height
                        )
                        cameraOffset = clampedCameraOffset(proposed, origin: origin, size: size)
                    }
                    .onEnded { _ in isDraggingCamera = false }
            )
            .accessibilityElement(children: .contain)
            .accessibilityLabel(JarvisVoiceLocalization.string(.viewfinder))
            .accessibilityAddTraits(.isButton)
    }

    private func clampedCameraOffset(_ offset: CGSize, origin: CGPoint, size: CGSize) -> CGSize {
        let halfWidth = VoiceScreenMetrics.voiceCameraTileWidth / 2
        let halfHeight = VoiceScreenMetrics.voiceCameraTileHeight / 2
        let x = min(max(origin.x + offset.width, halfWidth), size.width - halfWidth)
        let y = min(max(origin.y + offset.height, halfHeight), size.height - halfHeight)
        return CGSize(width: x - origin.x, height: y - origin.y)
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

private struct VoicePhotoViewfinder: View {
    @Environment(\.dismiss) private var dismiss
    let camera: VoiceCameraCapture
    let onCapture: () -> Void

    var body: some View {
        ZStack {
            JarvisScreenBackground()
            VoiceCameraPreview(session: camera.session)
                .ignoresSafeArea()
            VStack {
                HStack {
                    JarvisIconButton(
                        title: JarvisVoiceLocalization.string(.close),
                        systemImage: "xmark",
                        identifier: "voice.camera.close",
                        action: { dismiss() }
                    )
                    Spacer()
                }
                Spacer()
                JarvisShutterButton(
                    title: JarvisVoiceLocalization.string(.takePhoto),
                    identifier: "voice.camera.shutter",
                    action: onCapture
                )
                .padding(.bottom, VoiceScreenMetrics.voiceControlBottomInset)
            }
            .jarvisPadding(.medium)
        }
    }
}

struct VoiceMiniBar: View {
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOverEnabled
    @Environment(\.scenePhase) private var scenePhase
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

    private var controls: some View {
        JarvisThemeHStack(spacing: .medium) {
            JarvisLabelledButton(
                title: model.statusText,
                systemImage: "waveform",
                identifier: "voice.mini.restore",
                isFullWidth: true,
                isLeading: true,
                accessibilityTitle: "\(JarvisVoiceLocalization.string(.restore)). \(model.statusText)",
                action: onRestore
            )

            JarvisIconButton(
                title: JarvisVoiceLocalization.string(model.isMuted ? .unmute : .mute),
                systemImage: model.isMuted ? "mic.slash.fill" : "mic.fill",
                identifier: "voice.mini.mic",
                isDisabled: !model.canUseControls,
                isSelected: model.isMuted
            ) { Task { await model.toggleMute() } }

            JarvisIconButton(
                title: JarvisVoiceLocalization.string(.end),
                systemImage: "phone.down.fill",
                identifier: "voice.mini.end",
                tint: VoiceScreenMetrics.voiceEndActionColor
            ) { Task { await model.end() } }
        }
        .jarvisPadding(.horizontal, .medium)
        .jarvisGlassSurface(cornerRadius: JarvisSwiftUITheme.baseline.radius.surface)
        .jarvisPadding(.horizontal, .medium)
    }
}

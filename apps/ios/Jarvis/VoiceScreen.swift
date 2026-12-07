import AVFoundation
import JarvisCore
import ReplayKit
import SwiftUI

enum VoiceScreenMetrics {
    static let voiceControlBottomInset: CGFloat = 24
    static let voiceVerticalSwipeDistance: CGFloat = 32
    static let voicePanelEdgeInset: CGFloat = 14
    static let panelMotion: Animation = .smooth(duration: 0.55)
    static let voiceAccessibilityCaptionMaximumHeight: CGFloat = 360
    static let voiceCameraShadowOpacity: CGFloat = 0.18
    static let voiceCameraShadowRadius: CGFloat = 12
    static let voiceCameraShadowYOffset: CGFloat = 6
    static let voiceCameraTileControlClearance: CGFloat = 108
    static let voiceCameraTileInset: CGFloat = 18
    static let voiceCameraTileWidth: CGFloat = 122
    static let voiceCameraTileHeight: CGFloat = 164
    static let voiceCaptionFadeDepth: CGFloat = 16
    static let voiceCaptionLineSpacing: CGFloat = 4
    static let voiceCaptionMaximumHeight: CGFloat = 236
    static let voiceCaptionSpeakerSpacing: CGFloat = 6
    static let voiceContentSpacing: CGFloat = 14
    static let voiceControlSpacing: CGFloat = 16
    static let voiceScreenShareBarHeight: CGFloat = 58
    static let voiceScreenShareBarSpacing: CGFloat = 14
    static let voiceStatusFontSize: CGFloat = 24
    static let voiceMinimizeSpringResponse: CGFloat = 0.38
    static let voiceMinimizeSpringDamping: CGFloat = 0.9
    static let voiceEndActionColor = Color.red
}

struct VoiceScreenView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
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
    @State private var captionFollow = ChatFollowState()
    @State private var expandedWindow = false
    @State private var panelHeight: CGFloat = 0

    var body: some View {
        GeometryReader { geometry in
            // The stage draws edge to edge. The foreground starts inside the safe area.
            let insets = geometry.safeAreaInsets
            let stage = CGSize(width: geometry.size.width + insets.leading + insets.trailing,
                               height: geometry.size.height + insets.top + insets.bottom)
            let belowOrb = max(0, JarvisNeuralStage.orbFrame(in: stage).maxY - insets.top)
            ZStack {
                JarvisNeuralStage(activity: orbActivity)

                JarvisThemeVStack(spacing: .medium) {
                    statusAndCaptions(belowOrb: belowOrb, screenSize: geometry.size)
                    if model.showsConnectionRecovery {
                        connectionRecoveryActions
                    } else {
                        if let errorMessage = model.errorMessage {
                            Text(errorMessage)
                                .font(.footnote)
                                .foregroundStyle(model.isPreview ? Color.secondary : JarvisStatusRole.failure.color)
                                .multilineTextAlignment(.center)
                                .accessibilityAddTraits(.updatesFrequently)
                        }
                        if let workspaceRuntime {
                            VoiceContentSlot(
                                runtime: workspaceRuntime,
                                language: language,
                                maximumHeight: panelMaximumHeight(in: geometry.size),
                                height: $panelHeight,
                                isExpanded: $expandedWindow
                            )
                        }
                    }
                }
                .jarvisPadding(.horizontal, .medium)
                .padding(.bottom,
                         JarvisSwiftUITheme.baseline.size.touchTarget +
                         VoiceScreenMetrics.voiceControlBottomInset +
                         VoiceScreenMetrics.voiceContentSpacing +
                         screenShareReservation)

                JarvisThemeVStack(spacing: .medium) {
                    Spacer(minLength: 0)
                    if !model.showsConnectionRecovery {
                        if model.isScreenSharing {
                            screenShareBar
                        }
                        controls
                            .padding(.bottom, VoiceScreenMetrics.voiceControlBottomInset)
                            .disabled(fixtureMode)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)

                if !model.showsConnectionRecovery, let camera = model.camera, model.isCameraEnabled {
                    cameraTile(camera, in: geometry.size)
                }
            }
            .jarvisAnimation(reduceMotion ? nil : VoiceScreenMetrics.panelMotion, value: panelHeight)
        }
        .toolbar(.hidden, for: .navigationBar)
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
            .jarvisThemeFrame(width: 1, height: 1) // design-guard: allow numericFrame — hidden system screen-sharing picker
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

    private func statusAndCaptions(belowOrb: CGFloat, screenSize: CGSize) -> some View {
        let showsCaptions = model.isCaptionsEnabled && hasCaptions && !expandedWindow && !model.showsConnectionRecovery
        let captionHeight = captionMaximumHeight(in: screenSize, alongsidePanel: visiblePanelHeight > 0)
        let statusHeight = JarvisSwiftUITheme.baseline.size.touchTarget
        return GeometryReader { room in
            let needed = statusHeight + (showsCaptions ? captionHeight + theme.spacing.medium : 0)
            let fitsBelowOrb = belowOrb + needed <= room.size.height
            VStack(spacing: 0) {
                statusLabel.fixedSize(horizontal: false, vertical: true)
                if showsCaptions {
                    captions(maximumHeight: captionHeight)
                        .frame(maxHeight: .infinity, alignment: .center)
                }
            }
            // This offset is already measured from the resolved orb and safe-area frames.
            .padding(.top, fitsBelowOrb ? belowOrb : 0) // design-guard: allow numericPadding — offset is resolved from the orb and safe-area frames
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            .jarvisAnimation(reduceMotion ? nil : VoiceScreenMetrics.panelMotion, value: fitsBelowOrb)
        }
        .frame(minHeight: statusHeight)
    }

    private var statusLabel: some View {
        let speaking = model.voiceState == .speaking
        let animate = !fixtureMode && connectionTitle == nil && (model.voiceState == .thinking || speaking)
        return Text(connectionTitle ?? model.statusText)
            .jarvisThemeFont(points: VoiceScreenMetrics.voiceStatusFontSize, weight: .semibold)
            .jarvisShimmer(isActive: animate, duration: speaking ? 2.1 : 3.2)
            .foregroundStyle(.primary.opacity(0.82))
            .contentTransition(.opacity)
            .frame(maxWidth: .infinity, minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
            .contentShape(Rectangle())
            .gesture(minimizeGesture)
            .modifier(VoiceMinimizeAction(
                isEnabled: model.isSessionActive && !model.showsConnectionRecovery,
                action: minimizeVoice
            ))
    }

    private var hasCaptions: Bool {
        model.captionEntries.contains(where: { !$0.text.isEmpty }) || !model.sentMedia.isEmpty
    }

    private func startVoice() async {
        workspaceRuntime?.beginVoiceVisuals()
        workspaceRuntime?.reportActive()
        await model.start()
    }

    private var orbActivity: JarvisOrbActivity {
        JarvisOrbActivity(voiceState: model.voiceState, isMuted: model.showsConnectionRecovery || model.isMuted)
    }

    private var connectionTitle: String? {
        guard model.showsConnectionRecovery else { return nil }
        let key: JarvisNotesLocalizationKey =
            model.connectionPresentationState == .lost ? .voiceConnectionLost : .voiceRetrying
        return JarvisNotesLocalization.string(key, language: language)
    }

    private var connectionRecoveryActions: some View {
        HStack(spacing: VoiceScreenMetrics.voiceControlSpacing) {
            JarvisLabelledButton(
                title: JarvisNotesLocalization.string(.voiceRetryNow, language: language),
                systemImage: "arrow.clockwise",
                identifier: "voice.retryNow",
                isDisabled: model.connectionPresentationState == .retrying,
                isFullWidth: true
            ) {
                Task { await model.retryNow() }
            }

            JarvisLabelledButton(
                title: JarvisNotesLocalization.string(.voiceConnectionEnd, language: language),
                systemImage: "phone.down.fill",
                identifier: "voice.connectionEnd",
                isFullWidth: true
            ) {
                Task {
                    await model.end()
                    onEnd()
                }
            }
        }
        .jarvisPadding(.horizontal, .medium)
    }

    /// The panel's height while it is on screen; a connection recovery replaces it with its own actions.
    private var visiblePanelHeight: CGFloat {
        model.showsConnectionRecovery ? 0 : panelHeight
    }

    private var screenShareReservation: CGFloat {
        model.isScreenSharing ? VoiceScreenMetrics.voiceScreenShareBarHeight : 0
    }

    private func panelMaximumHeight(in size: CGSize) -> CGFloat {
        let available = spaceForPanelAndCaptions(in: size)
        if expandedWindow { return available }
        let captions = model.isCaptionsEnabled && hasCaptions
            ? captionMaximumHeight(in: size, alongsidePanel: true) + theme.spacing.medium : 0
        return min(max(0, available - captions), size.height * 0.5)
    }

    private func spaceForPanelAndCaptions(in size: CGSize) -> CGFloat {
        max(0, size.height - JarvisSwiftUITheme.baseline.size.touchTarget - JarvisSwiftUITheme.baseline.size.touchTarget -
            VoiceScreenMetrics.voiceControlBottomInset - screenShareReservation - theme.spacing.medium * 3)
    }

    private func captionMaximumHeight(in size: CGSize, alongsidePanel: Bool) -> CGFloat {
        let maximum = dynamicTypeSize.isAccessibilitySize
            ? VoiceScreenMetrics.voiceAccessibilityCaptionMaximumHeight
            : VoiceScreenMetrics.voiceCaptionMaximumHeight
        let preferred = min(maximum, size.height * (dynamicTypeSize.isAccessibilitySize ? 0.42 : 0.32))
        guard alongsidePanel else { return preferred }
        let minimumPanel = JarvisSwiftUITheme.baseline.size.touchTarget * 3
        let available = spaceForPanelAndCaptions(in: size) - minimumPanel - VoiceScreenMetrics.voiceContentSpacing
        return min(preferred, max(JarvisSwiftUITheme.baseline.size.touchTarget * 1.5, available))
    }

    private func sentMediaLabel(_ kind: VoiceSentMedia.Kind) -> String {
        switch kind {
        case .photo: JarvisVoiceLocalization.string(.sentPhoto)
        case .video: JarvisVoiceLocalization.string(.sentVideo)
        case .screen: JarvisVoiceLocalization.string(.sentScreen)
        }
    }

    private var sentMediaStrip: some View {
        HStack(spacing: VoiceScreenMetrics.voiceCaptionSpeakerSpacing) {
            ForEach(model.sentMedia) { media in
                if let image = UIImage(data: media.jpeg) {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFill()
                        .frame(width: JarvisSwiftUITheme.baseline.size.touchTarget, height: JarvisSwiftUITheme.baseline.size.touchTarget)
                        .clipShape(RoundedRectangle(cornerRadius: theme.radius.surface / 2, style: .continuous))
                        .overlay(alignment: .bottomTrailing) {
                            if media.kind != .photo {
                                JarvisIcon(media.kind == .video ? .videoFill : .rectangleOnRectangle)
                                    .font(.caption2)
                                    .foregroundStyle(.white)
                                    .jarvisPadding(.xxSmall)
                            }
                        }
                        .accessibilityLabel(sentMediaLabel(media.kind))
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .center)
    }

    private func captions(maximumHeight: CGFloat) -> some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .center, spacing: VoiceScreenMetrics.voiceCaptionLineSpacing) {
                    if !model.sentMedia.isEmpty {
                        sentMediaStrip
                    }
                    ForEach(model.captionEntries.filter { !$0.text.isEmpty }) { caption in
                        captionLine(
                            label: JarvisNotesLocalization.string(
                                caption.speaker == .dan ? .voiceCaptionYou : .voiceCaptionJarvis,
                                language: appLanguage
                            ),
                            text: caption.text
                        )
                    }
                    // Include the clear margin in the scroll target so the latest words stay above the fade.
                    Color.clear.frame(height: VoiceScreenMetrics.voiceCaptionFadeDepth).id("caption.latest")
                }
                .padding(.top, VoiceScreenMetrics.voiceCaptionFadeDepth)
                .jarvisPadding(.horizontal, .medium)
                .frame(maxWidth: .infinity)
            }
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .defaultScrollAnchor(.center, for: .alignment)
            .defaultScrollAnchor(captionFollow.shouldFollow ? .bottom : nil, for: .sizeChanges)
            .onScrollPhaseChange { _, new in
                if captionFollow.scrollPhaseChanged(.init(new)) {
                    proxy.scrollTo("caption.latest", anchor: .bottom)
                }
            }
            .onScrollGeometryChange(for: ChatFollowState.Viewport.self) { .init($0) } action: { old, new in
                var updated = captionFollow
                _ = updated.viewportChanged(from: old, to: new)
                if updated != captionFollow { captionFollow = updated }
            }
            .onChange(of: model.captionEntries) { _, _ in
                if captionFollow.shouldFollow { proxy.scrollTo("caption.latest", anchor: .bottom) }
            }
        }
        .frame(maxWidth: .infinity)
        .frame(maxHeight: maximumHeight)
        .mask {
            VStack(spacing: 0) {
                LinearGradient(colors: [.clear, .black], startPoint: .top, endPoint: .bottom)
                    .frame(height: VoiceScreenMetrics.voiceCaptionFadeDepth)
                Color.black
                LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom)
                    .frame(height: VoiceScreenMetrics.voiceCaptionFadeDepth)
            }
        }
        .onAppear { captionFollow = ChatFollowState() }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(captionAccessibilityLabel)
        .accessibilityAddTraits(.updatesFrequently)
    }

    private var captionAccessibilityLabel: String {
        [
            JarvisNotesLocalization.string(.voiceCaptionsLabel, language: appLanguage),
            model.captionEntries
                .filter { !$0.text.isEmpty }
                .map { entry in
                    let speaker = JarvisNotesLocalization.string(
                        entry.speaker == .dan ? .voiceCaptionYou : .voiceCaptionJarvis,
                        language: appLanguage
                    )
                    return "\(speaker). \(entry.text)"
                }
                .joined(separator: ". "),
        ]
            .filter { !$0.isEmpty }
            .joined(separator: ". ")
    }

    private var appLanguage: JarvisAppLanguage {
        .default
    }

    private func captionLine(label: String, text: String) -> some View {
        VStack(spacing: VoiceScreenMetrics.voiceCaptionSpeakerSpacing) {
            Text(label)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(JarvisTextTone.secondary.style)
            Text(text)
                .font(.body.weight(.medium))
                .foregroundStyle(JarvisTextTone.primary.style)
                .multilineTextAlignment(.center)
                .lineSpacing(VoiceScreenMetrics.voiceCaptionLineSpacing)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .center)
        .accessibilityElement(children: .combine)
    }

    private var controls: some View {
        HStack(spacing: VoiceScreenMetrics.voiceControlSpacing) {
            if model.microphoneDenied {
                VoiceControlButton(
                    symbol: "mic.slash",
                    label: JarvisVoiceLocalization.string(.openSettings),
                    isSelected: false,
                    disabled: false,
                    action: model.openSettings
                )
            } else if model.signInRequired {
                VoiceControlButton(
                    symbol: "person.crop.circle.badge.exclamationmark",
                    label: JarvisVoiceLocalization.string(.signInRequired),
                    isSelected: false,
                    disabled: true
                ) {}
            } else if !model.isSessionActive {
                VoiceControlButton(
                    symbol: "arrow.clockwise",
                    label: JarvisVoiceLocalization.string(.reconnect),
                    isSelected: false,
                    disabled: false
                ) {
                    Task { await startVoice() }
                }
            } else {
                VoiceControlButton(
                    symbol: model.isMuted ? "mic.slash.fill" : "mic.fill",
                    label: JarvisVoiceLocalization.string(model.isMuted ? .unmute : .mute),
                    isSelected: model.isMuted,
                    disabled: !model.canUseControls,
                    identifier: "voice.mic"
                ) {
                    Task { await model.toggleMute() }
                }

                VoiceControlButton(
                    symbol: model.isOnSpeaker ? "speaker.wave.3.fill" : "speaker.wave.1",
                    label: JarvisVoiceLocalization.string(.speaker),
                    isSelected: model.isOnSpeaker,
                    disabled: !model.isAudioReady || !model.canUseControls,
                    identifier: "voice.speaker",
                    action: model.toggleSpeaker
                )
            }

            JarvisMenuButton(
                title: JarvisVoiceLocalization.string(.add),
                systemImage: "plus",
                identifier: "voice.add",
                isDisabled: !model.canUseControls
            ) {
                if let workspaceRuntime {
                    VoiceWindowMenu(runtime: workspaceRuntime, language: language)
                }
                Group {
                    if model.cameraPermissionDenied {
                        Button(JarvisVoiceLocalization.string(.cameraSettings), systemImage: "gearshape") {
                            model.openSettings()
                        }
                    }
                    Toggle(isOn: Binding(
                        get: { model.isCameraEnabled },
                        set: { enabled in
                            Task { enabled ? await model.startCamera() : await model.stopCamera() }
                        }
                    )) {
                        Label(JarvisVoiceLocalization.string(.enableVideo), systemImage: "video")
                    }
                    .accessibilityIdentifier("voice.enableVideo")
                    Button(JarvisVoiceLocalization.string(.camera), systemImage: "camera") {
                        Task {
                            if await model.beginPhotoSession() { showsCameraViewfinder = true }
                        }
                    }
                    .accessibilityIdentifier("voice.photo")
                    if model.isScreenSharing {
                        Button(JarvisVoiceLocalization.string(.stopSharing), systemImage: "stop.circle") {
                            model.requestStopScreenSharing()
                        }
                    } else {
                        Button(JarvisVoiceLocalization.string(.shareScreen), systemImage: "rectangle.on.rectangle") {
                            if VoiceBroadcastExtension.isInstalled {
                                screenSharePickerToken += 1
                            } else {
                                screenShareProblem = JarvisVoiceLocalization.string(.screenShareUnavailable)
                            }
                        }
                    }
                }
                .disabled(model.visualInputUnavailable)
            }

            VoiceControlButton(
                symbol: nil,
                label: JarvisNotesLocalization.string(
                    model.isCaptionsEnabled ? .voiceHideCaptions : .voiceShowCaptions,
                    language: appLanguage
                ),
                isSelected: model.isCaptionsEnabled,
                disabled: false,
                title: "CC"
            ) {
                model.toggleCaptions()
            }

            VoiceControlButton(
                symbol: "phone.down.fill",
                label: JarvisVoiceLocalization.string(.end),
                isSelected: false,
                disabled: !model.isSessionActive,
                identifier: "voice.end",
                isEnd: true
            ) {
                Task {
                    await model.end()
                    onEnd()
                }
            }
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .contain)
    }

    private var screenShareBar: some View {
        HStack(spacing: VoiceScreenMetrics.voiceScreenShareBarSpacing) {
            JarvisIcon(.recordCircle)
                .accessibilityHidden(true)
            Text(JarvisVoiceLocalization.string(.sharingScreen))
                .font(.body.weight(.medium))
            Spacer(minLength: 0)
            JarvisLabelledButton(
                title: JarvisVoiceLocalization.string(.stop),
                identifier: "voice.stopSharing",
                accessibilityTitle: JarvisVoiceLocalization.string(.stopSharing)
            ) { model.requestStopScreenSharing() }
        }
        .jarvisPadding(.horizontal, .medium)
        .frame(maxWidth: .infinity)
        .frame(height: VoiceScreenMetrics.voiceScreenShareBarHeight)
        .jarvisGlassSurface(cornerRadius: VoiceScreenMetrics.voiceScreenShareBarHeight / 2)
        .jarvisPadding(.horizontal, .medium)
        .accessibilityElement(children: .contain)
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

private struct VoiceControlButton: View {
    let symbol: String?
    let label: String
    let isSelected: Bool
    let disabled: Bool
    var title: String? = nil
    var identifier = ""
    var isEnd = false
    let action: () -> Void

    var body: some View {
        JarvisIconButton(
            title: label,
            systemImage: title == nil ? symbol : nil,
            identifier: identifier,
            text: title,
            isDisabled: disabled,
            isSelected: isSelected,
            tint: isEnd ? VoiceScreenMetrics.voiceEndActionColor : nil,
            action: action
        )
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

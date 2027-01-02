import AVFoundation
import JarvisCore
import SwiftUI
import UIKit

// ScreenPhoneLiveVideo: the live video in Voice. A small floating preview, the same video full screen behind the call's
// controls, the message frame for a camera that is starting, refused or unavailable, and the window that holds a
// picture taken in the camera screen. The screen (`VoiceScreenView`) decides which one is shown.

private enum VoiceVideoMetrics {
    static let tileRing: CGFloat = 1
    static let tileShadowOpacity = 0.18
    static let tileShadowRadius: CGFloat = 12
    static let tileShadowY: CGFloat = 6
    static let dragDistance: CGFloat = 8

    static let tileBorderOpacity = 0.25
    static let tileScrimTop = 0.33
    static let tileScrimBottom = 0.73
    static let tileScrimClearFrom = 0.29
    static let tileScrimClearTo = 0.6
    static let tileExpandInset: CGFloat = 4
    static let tileButtonsInset: CGFloat = 2

    static let barInset: CGFloat = 10
    static let barGap: CGFloat = 6
    static let topInset: CGFloat = 10
    static let chromeGap: CGFloat = 8
    static let railGap: CGFloat = 8
    static let railIcon: CGFloat = 24

    static let pausedDimOpacity = 0.45
    static let messageFillOpacity = 0.7
    static let messageGap: CGFloat = 12
    static let messageButtonGap: CGFloat = 8
    static let startingIcon: CGFloat = 34

    /// A swipe this soon after a pinch is the fingers leaving, not a wish to shrink the picture.
    static let pinchSettles: TimeInterval = 0.5
}

private func videoText(_ key: JarvisVoiceLocalizationKey) -> String {
    JarvisVoiceLocalization.string(key)
}

// MARK: - Picture

/// The full screen picture lies behind the controls, so a tap arrives above it and is handed down to the view that
/// draws it.
@MainActor
final class VoiceVideoFocusTarget {
    private weak var view: UIView?
    private var handler: ((UIView, CGPoint) -> Bool)?

    func attach(_ view: UIView, focus: @escaping (UIView, CGPoint) -> Bool) {
        self.view = view
        handler = focus
    }

    /// False when there is no picture there, or its camera cannot focus.
    func focus(atWindowPoint point: CGPoint) -> Bool {
        guard let view, let handler, view.window != nil else { return false }
        return handler(view, view.convert(point, from: nil))
    }
}

/// What the camera sees. The simulator has no camera, so a fixture shows a drawn stand-in (`session` is nil there). A
/// Live call hands its `feed` instead: the picture is the track it sends.
private struct VoiceVideoPicture: View {
    let session: AVCaptureSession?
    let feed: (any LiveCameraFeed)?
    let isPaused: Bool
    /// Crops to fill the area instead of drawing the whole picture. A Realtime preview always fills.
    var fills = false
    var onPictureSize: @MainActor (CGSize) -> Void = { _ in }
    var focusTarget: VoiceVideoFocusTarget?
    /// Focuses a Realtime camera at a point in its own space.
    var onFocus: ((CGPoint) -> Bool)?

    @Environment(\.jarvisDesign) private var design

    var body: some View {
        ZStack {
            design.palette.surfaceSunken // design-guard: allow opaqueSurfaceFill — ground under live video
            if let feed {
                LiveCameraPreview(
                    feed: feed, fills: fills, onPictureSize: onPictureSize,
                    onView: { view in
                        focusTarget?.attach(view) { [weak feed] view, point in
                            feed?.focusCamera(at: point, in: view) ?? false
                        }
                    }
                )
                .id(ObjectIdentifier(feed))
                .allowsHitTesting(false)
            } else if let session {
                VoiceCameraPreview(session: session, onView: { view in
                    focusTarget?.attach(view) { view, point in
                        guard let preview = view as? VoiceCameraPreview.PreviewView, let onFocus else { return false }
                        return onFocus(preview.previewLayer.captureDevicePointConverted(fromLayerPoint: point))
                    }
                })
            } else {
                JarvisStandInPictureView()
            }
            if isPaused {
                design.palette.page.opacity(VoiceVideoMetrics.pausedDimOpacity)
            }
        }
        .clipped()
        .jarvisMotion(.base, value: isPaused)
    }
}

// MARK: - Small preview

/// Centre below Camera, Screen and PC until the first drag. Tapping the picture expands it.
struct VoiceVideoTile: View {
    let session: AVCaptureSession?
    var feed: (any LiveCameraFeed)?
    let isPaused: Bool
    let canSwitch: Bool
    let area: CGSize
    let bottomClearance: CGFloat
    /// Owned by the screen, so the place is kept while the preview is expanded or hidden.
    @Binding var position: VoiceVideoPreviewPosition?
    let belowActions: CGFloat
    let targetWidth: CGFloat
    let onExpand: () -> Void
    let onStop: () -> Void
    let onSwitch: () -> Void
    var onHidePreview: (() -> Void)?
    var framing: CameraFraming?
    var onZoom: (Double) -> Void = { _ in }

    @Environment(\.jarvisTheme) private var theme
    @GestureState private var dragTranslation: CGSize = .zero

    private var layout: VoiceVideoPreviewLayout {
        VoiceVideoPreviewLayout(
            areaWidth: Double(area.width), areaHeight: Double(area.height), bottomClearance: Double(bottomClearance),
            targetWidth: Double(targetWidth)
        )
    }

    private func dragged(by translation: CGSize) -> VoiceVideoPreviewPosition {
        layout.position(from: position ?? layout.belowActions(Double(belowActions)), byX: Double(translation.width), byY: Double(translation.height))
    }

    // Kept in small typed pieces: as one expression the compiler cannot type-check it in reasonable time.
    var body: some View {
        let center = layout.center(at: dragged(by: dragTranslation))
        picture
            .overlay(alignment: .topTrailing) { expandButton }
            .overlay(alignment: .topLeading) { zoomButton }
            .overlay(alignment: .bottom) { buttons }
            .accessibilityElement(children: .contain)
            .accessibilityLabel(videoText(.videoPreview))
            .accessibilityAction(named: Text(videoText(.videoExpand)), onExpand)
            .gesture(drag)
            .position(x: CGFloat(center.x), y: CGFloat(center.y))
    }

    private var picture: some View {
        let shape = RoundedRectangle(cornerRadius: theme.radius.surface, style: .continuous)
        return VoiceVideoPicture(
            session: session, feed: feed, isPaused: isPaused, fills: true
        )
        .frame(width: CGFloat(layout.pictureWidth), height: CGFloat(layout.pictureHeight))
        .overlay { scrim }
        .clipShape(shape)
        .overlay {
            shape.strokeBorder(
                Color.white.opacity(VoiceVideoMetrics.tileBorderOpacity), lineWidth: VoiceVideoMetrics.tileRing
            )
            .allowsHitTesting(false)
        }
        .shadow(
            color: Color.black.opacity(VoiceVideoMetrics.tileShadowOpacity),
            radius: VoiceVideoMetrics.tileShadowRadius, y: VoiceVideoMetrics.tileShadowY
        )
        .contentShape(shape)
        .onTapGesture(perform: onExpand)
        // The buttons keep their room when a small picture is narrower or shorter than they are.
        .frame(width: CGFloat(layout.width), height: CGFloat(layout.height))
    }

    /// Just enough shade at the top and bottom for the bare icons; the middle of the picture stays clear.
    private var scrim: some View {
        LinearGradient(
            stops: [
                .init(color: Color.black.opacity(VoiceVideoMetrics.tileScrimTop), location: 0),
                .init(color: .clear, location: VoiceVideoMetrics.tileScrimClearFrom),
                .init(color: .clear, location: VoiceVideoMetrics.tileScrimClearTo),
                .init(color: Color.black.opacity(VoiceVideoMetrics.tileScrimBottom), location: 1),
            ],
            startPoint: .top, endPoint: .bottom
        )
        .allowsHitTesting(false)
    }

    private var expandButton: some View {
        JarvisVideoBareButton(
            title: videoText(.videoExpand), systemImage: "arrow.up.left.and.arrow.down.right",
            identifier: "voice.video.expand", action: onExpand
        )
        // The same moves as a drag, for VoiceOver.
        .accessibilityAction(named: Text(videoText(.videoMoveTopLeft))) { move(to: .topLeft) }
        .accessibilityAction(named: Text(videoText(.videoMoveTopRight))) { move(to: .topRight) }
        .accessibilityAction(named: Text(videoText(.videoMoveBottomLeft))) { move(to: .bottomLeft) }
        .accessibilityAction(named: Text(videoText(.videoMoveBottomRight))) { move(to: .bottomRight) }
        .padding(VoiceVideoMetrics.tileExpandInset)
    }

    /// The small picture's tap expands it, so its zoom is one button; focus and the full choice are on full screen.
    @ViewBuilder
    private var zoomButton: some View {
        if let framing, framing.hasZoomChoice {
            JarvisVideoZoomButton(framing: framing, onSelect: onZoom, onExpand: onExpand)
                .padding(VoiceVideoMetrics.tileExpandInset)
        }
    }

    /// Stop, hide and flip in equal columns along the bottom edge.
    private var buttons: some View {
        HStack(spacing: 0) {
            JarvisVideoBareButton(
                title: videoText(.videoStop), systemImage: "video.slash",
                identifier: "voice.video.stop", action: onStop
            )
            .frame(maxWidth: .infinity)
            if let onHidePreview {
                JarvisVideoBareButton(
                    title: LiveVoiceCopy.hidePreview, systemImage: "eye.slash",
                    identifier: "voice.video.hide", action: onHidePreview
                )
                .frame(maxWidth: .infinity)
            }
            if canSwitch {
                JarvisVideoBareButton(
                    title: videoText(.cameraSwitch), systemImage: "arrow.triangle.2.circlepath.camera",
                    identifier: "voice.video.switch", action: onSwitch
                )
                .frame(maxWidth: .infinity)
            }
        }
        .padding(.horizontal, CGFloat(layout.buttonInset))
        .padding(.bottom, VoiceVideoMetrics.tileButtonsInset)
    }

    private var drag: some Gesture {
        DragGesture(minimumDistance: VoiceVideoMetrics.dragDistance, coordinateSpace: .global)
            .updating($dragTranslation) { value, state, _ in state = value.translation }
            .onEnded { value in position = dragged(by: value.translation) }
    }

    private func move(to target: VoiceVideoPreviewPosition) {
        position = target
    }
}

// MARK: - Expanded

/// The live video behind the whole call, edge to edge under the system bars and the controls.
struct VoiceFullScreenVideo: View {
    let session: AVCaptureSession?
    var feed: (any LiveCameraFeed)?
    let isPaused: Bool
    var focusTarget: VoiceVideoFocusTarget?
    var onFocus: ((CGPoint) -> Bool)?

    var body: some View {
        VoiceVideoPicture(
            session: session, feed: feed, isPaused: isPaused, fills: true, focusTarget: focusTarget, onFocus: onFocus
        )
        .allowsHitTesting(false)
        .accessibilityHidden(true)
        .ignoresSafeArea()
    }
}

/// What lies on the full screen video above the call's controls: the state pill at the top with the captions under
/// it, the camera icons down the right side, the zoom between them and any notice at the bottom. A tap on the picture
/// focuses there and a pinch zooms. A swipe down, or Minimize, goes back to the small preview; the camera and the call
/// go on.
struct VoiceFullScreenVideoControls: View {
    /// The state pill, the captions and the notices. The screen owns what they say.
    let status: AnyView
    let captions: AnyView
    /// Room kept for the captions, so a large notice or a short phone never squeezes them away.
    let captionsMinimumHeight: CGFloat
    let notices: AnyView
    let canSwitch: Bool
    let hasTorch: Bool
    let isTorchOn: Bool
    /// The typed field has the keyboard: a tap or swipe on the picture only puts it away.
    let isTyping: Bool
    let onDismissKeyboard: () -> Void
    let onSwitch: () -> Void
    let onTorch: () -> Void
    let onMinimize: () -> Void
    let onStop: () -> Void
    var onHidePreview: (() -> Void)?
    var framing: CameraFraming?
    var onZoom: (Double) -> Void = { _ in }
    var onPinch: (_ scale: CGFloat, _ began: Bool) -> Void = { _, _ in }
    /// Focuses at a point of the screen; false when nothing there can be focused.
    var onFocus: (CGPoint) -> Bool = { _ in false }

    @State private var focusMark: JarvisFocusMark?
    @State private var surfaceOrigin = CGPoint.zero
    @GestureState private var isPinching = false
    @State private var pinchStarted = false
    @State private var pinchedAt = Date.distantPast

    var body: some View {
        ZStack {
            swipeSurface
            VStack(spacing: VoiceVideoMetrics.chromeGap) {
                if !isTyping {
                    status
                        .fixedSize(horizontal: false, vertical: true)
                        .allowsHitTesting(false)
                }
                ZStack(alignment: .top) { captions }
                    .frame(
                        maxWidth: .infinity, minHeight: captionsMinimumHeight, maxHeight: .infinity, alignment: .top
                    )
                cameraRow
                    // The buttons keep their 44 pt size, so their marks stop growing before they would meet.
                    .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                    .layoutPriority(1)
                // Large text or a long notice scrolls here, so the camera buttons never leave the screen.
                ViewThatFits(in: .vertical) {
                    notices
                    ScrollView { notices }.scrollBounceBehavior(.basedOnSize)
                }
                .layoutPriority(1)
            }
            .padding(.horizontal, VoiceScreenMetrics.voiceVideoFrameInset)
            .padding(.top, VoiceVideoMetrics.topInset)
        }
        .accessibilityElement(children: .contain)
        .accessibilityAction(.escape, onMinimize)
    }

    private var swipeSurface: some View {
        Color.clear
            .contentShape(Rectangle())
            .onGeometryChange(for: CGPoint.self) { $0.frame(in: .global).origin } action: { surfaceOrigin = $0 }
            .onTapGesture(coordinateSpace: .global) { location in
                if isTyping {
                    onDismissKeyboard()
                } else if onFocus(location) {
                    focusMark = JarvisFocusMark(
                        point: CGPoint(x: location.x - surfaceOrigin.x, y: location.y - surfaceOrigin.y))
                }
            }
            .gesture(
                DragGesture(minimumDistance: VoiceScreenMetrics.voiceVerticalSwipeDistance)
                    .onEnded { value in
                        guard Date.now.timeIntervalSince(pinchedAt) > VoiceVideoMetrics.pinchSettles else { return }
                        let direction = VoiceVerticalSwipe(
                            translation: value.translation,
                            minimumDistance: VoiceScreenMetrics.voiceVerticalSwipeDistance
                        )
                        guard direction == .down else { return }
                        if isTyping { onDismissKeyboard() } else { onMinimize() }
                    }
            )
            .simultaneousGesture(pinch)
            .onChange(of: isPinching) { _, pinching in
                if !pinching {
                    pinchStarted = false
                    pinchedAt = .now
                }
            }
            .jarvisFocusRing($focusMark)
            .accessibilityElement()
            .accessibilityLabel(videoText(.videoPreview))
            .accessibilityIdentifier("voice.video.fullscreen")
            .accessibilityAction(named: Text(videoText(.videoSmaller)), onMinimize)
    }

    private var pinch: some Gesture {
        MagnifyGesture()
            .updating($isPinching) { _, pinching, _ in pinching = true }
            .onChanged { value in
                guard !isTyping else { return }
                onPinch(value.magnification, !pinchStarted)
                pinchStarted = true
                pinchedAt = .now
            }
    }

    /// The zoom sits between the camera buttons at the bottom. Stop's column is kept free, mirrored on the left so the
    /// zoom stays centred; where that does not fit, the zoom takes a row of its own above the buttons.
    @ViewBuilder
    private var cameraRow: some View {
        if !isTyping, let framing, framing.hasZoomChoice {
            ViewThatFits {
                HStack(alignment: .bottom, spacing: VoiceVideoMetrics.railGap) {
                    Color.clear
                        .frame(width: JarvisPictureMetrics.touchTarget, height: JarvisPictureMetrics.touchTarget)
                        .allowsHitTesting(false)
                    Spacer(minLength: 0)
                    JarvisZoomSelector(framing: framing, onSelect: onZoom)
                    Spacer(minLength: 0)
                    VStack(spacing: VoiceVideoMetrics.railGap) { railButtons }
                }
                VStack(spacing: VoiceVideoMetrics.chromeGap) {
                    JarvisZoomSelector(framing: framing, onSelect: onZoom)
                    HStack(spacing: VoiceVideoMetrics.railGap) { railButtons }
                        .frame(maxWidth: .infinity, alignment: .trailing)
                }
            }
        } else {
            rail
        }
    }

    /// Bare icons down the right side; a short screen lays them in one row instead, so none is ever cut off.
    private var rail: some View {
        ViewThatFits(in: .vertical) {
            VStack(spacing: VoiceVideoMetrics.railGap) { railButtons }
            HStack(spacing: VoiceVideoMetrics.railGap) { railButtons }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }

    @ViewBuilder
    private var railButtons: some View {
        JarvisVideoBareButton(
            title: videoText(.videoSmaller), systemImage: "arrow.down.right.and.arrow.up.left",
            iconSize: VoiceVideoMetrics.railIcon, identifier: "voice.video.smaller", action: onMinimize
        )
        if canSwitch {
            JarvisVideoBareButton(
                title: videoText(.cameraSwitch), systemImage: "arrow.triangle.2.circlepath.camera",
                iconSize: VoiceVideoMetrics.railIcon, identifier: "voice.video.switch", action: onSwitch
            )
        }
        if hasTorch {
            JarvisVideoBareButton(
                title: videoText(.cameraLight),
                systemImage: isTorchOn ? "flashlight.on.fill" : "flashlight.off.fill",
                iconSize: VoiceVideoMetrics.railIcon, isLit: isTorchOn, identifier: "voice.video.light",
                action: onTorch
            )
            .accessibilityAddTraits(isTorchOn ? .isSelected : [])
        }
        if let onHidePreview {
            JarvisVideoBareButton(
                title: LiveVoiceCopy.hidePreview, systemImage: "eye.slash",
                iconSize: VoiceVideoMetrics.railIcon, identifier: "voice.video.hide", action: onHidePreview
            )
        }
        JarvisVideoBareButton(
            title: videoText(.videoStop), systemImage: "video.slash",
            iconSize: VoiceVideoMetrics.railIcon, identifier: "voice.video.stop", action: onStop
        )
    }
}

// MARK: - Message frame

/// The frame that stands where the video would be while the camera starts, is refused or is unavailable.
struct VoiceVideoMessageFrame: View {
    let mode: VoiceVideoMode
    let onOpenSettings: () -> Void
    let onClose: () -> Void
    let onTryAgain: () -> Void

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: theme.radius.surface, style: .continuous)
        ZStack {
            shape.fill(mode == .starting
                       ? design.palette.surfaceSunken
                       : design.palette.surface.opacity(VoiceVideoMetrics.messageFillOpacity))
            shape.strokeBorder(design.palette.line, lineWidth: VoiceVideoMetrics.tileRing)
            content
        }
        .accessibilityElement(children: .contain)
    }

    @ViewBuilder
    private var content: some View {
        switch mode {
        case .starting:
            JarvisIcon(systemName: "video")
                .font(JarvisFont.font(size: VoiceVideoMetrics.startingIcon))
                .foregroundStyle(design.palette.inkFaint)
                .accessibilityLabel(videoText(.cameraStarting))
        case .refused:
            VStack(spacing: VoiceVideoMetrics.messageGap) {
                JarvisPictureMessage(
                    systemImage: "video.slash", title: videoText(.cameraNotAllowed),
                    message: videoText(.videoNotAllowedBody)
                )
                HStack(spacing: VoiceVideoMetrics.messageButtonGap) {
                    JarvisLabelledButton(
                        title: videoText(.openSettings), identifier: "voice.video.settings",
                        isCompact: true, action: onOpenSettings
                    )
                    JarvisLabelledButton(
                        title: videoText(.close), identifier: "voice.video.close",
                        isCompact: true, action: onClose
                    )
                }
            }
        case .unavailable:
            VStack(spacing: VoiceVideoMetrics.messageGap) {
                JarvisPictureMessage(
                    systemImage: "video.slash", title: videoText(.cameraUnavailableTitle),
                    message: videoText(.videoUnavailableBody)
                )
                JarvisLabelledButton(
                    title: videoText(.cameraTryAgain), identifier: "voice.video.retry",
                    isCompact: true, action: onTryAgain
                )
            }
        case .none, .small, .expanded:
            EmptyView()
        }
    }
}

// MARK: - Photo

/// A picture taken in the camera screen, shown in the window slot while it goes to Jarvis and after it did or could not.
struct VoicePhotoWindow: View {
    let photo: Data
    let delivery: VoicePhotoSlot.Delivery
    let onClose: () -> Void

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @State private var image: UIImage?

    private var status: String {
        switch delivery {
        case .sending: videoText(.photoSending)
        case .sent: videoText(.photoSent)
        case .interrupted: videoText(.photoInterrupted)
        }
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: theme.radius.surface, style: .continuous)
        ZStack {
            design.palette.surfaceSunken // design-guard: allow opaqueSurfaceFill — ground under a video frame
            if let image {
                JarvisFilledPicture(image: image)
            }
        }
        .clipped()
        .clipShape(shape)
        .overlay(shape.strokeBorder(design.palette.lineStrong, lineWidth: VoiceVideoMetrics.tileRing))
        .overlay(alignment: .bottom) {
            HStack(spacing: VoiceVideoMetrics.barGap) {
                Text(status)
                    .font(JarvisFont.font(size: JarvisPictureMetrics.onVideoLabel, weight: .medium))
                    .foregroundStyle(design.palette.ink)
                    .padding(.horizontal, JarvisPictureMetrics.onVideoPillPaddingX)
                    .frame(height: JarvisPictureMetrics.onVideoHeight)
                    .background(design.palette.page.opacity(JarvisPictureMetrics.onVideoGroundOpacity), in: Capsule())
                Spacer(minLength: 0)
                JarvisVideoPillButton(
                    title: videoText(.close), systemImage: "xmark",
                    identifier: "voice.photo.close", action: onClose
                )
            }
            .padding(VoiceVideoMetrics.barInset)
        }
        .task(id: photo.count) { image = JarvisPhotoEncoder.displayImage(from: photo) }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(status)
    }
}

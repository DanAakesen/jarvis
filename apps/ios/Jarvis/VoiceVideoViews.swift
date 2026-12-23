import AVFoundation
import JarvisCore
import SwiftUI
import UIKit

// ScreenPhoneLiveVideo: the live video in Voice. A small floating preview, the same video full screen behind the call's
// controls, the message frame for a camera that is starting, refused or unavailable, and the window that holds a
// picture taken in the camera screen. The screen (`VoiceScreenView`) decides which one is shown.

enum VoiceVideoMode: Equatable {
    case none, small, expanded, starting, refused, unavailable
}

private enum VoiceVideoMetrics {
    static let tileRing: CGFloat = 1
    static let tileShadowOpacity = 0.18
    static let tileShadowRadius: CGFloat = 12
    static let tileShadowY: CGFloat = 6
    static let dragDistance: CGFloat = 8

    static let liveDot: CGFloat = 8
    static let liveDotHalo: CGFloat = 2
    static let liveDotHaloOpacity = 0.7
    static let liveDotInset: CGFloat = 7
    static let tileButton: CGFloat = 34
    static let tileButtonInset: CGFloat = 6
    static let expandMark: CGFloat = 22
    static let expandMarkIcon: CGFloat = 12
    static let expandMarkInset: CGFloat = 5

    static let frameInset: CGFloat = 12
    static let markHeight: CGFloat = 24
    static let markPaddingLeading: CGFloat = 8
    static let markPaddingTrailing: CGFloat = 10
    static let markDot: CGFloat = 7
    static let markGap: CGFloat = 6
    static let markFont: CGFloat = 12
    static let markInset: CGFloat = 10
    static let barInset: CGFloat = 10
    static let barGap: CGFloat = 6
    static let chromeGap: CGFloat = 8

    static let pausedDimOpacity = 0.45
    static let messageFillOpacity = 0.7
    static let messageGap: CGFloat = 12
    static let messageButtonGap: CGFloat = 8
    static let startingIcon: CGFloat = 34

    static let grow = Animation.smooth(duration: 0.42)
}

private func videoText(_ key: JarvisVoiceLocalizationKey) -> String {
    JarvisVoiceLocalization.string(key)
}

// MARK: - Picture

/// What the camera sees. The simulator has no camera, so a fixture shows a drawn stand-in (`session` is nil there). A
/// Live call hands its `feed` instead: the picture is the track it sends.
private struct VoiceVideoPicture: View {
    let session: AVCaptureSession?
    let feed: (any LiveCameraFeed)?
    let isPaused: Bool
    /// Crops to fill the area instead of drawing the whole picture. A Realtime preview always fills.
    var fills = false
    var onPictureSize: @MainActor (CGSize) -> Void = { _ in }

    @Environment(\.jarvisDesign) private var design

    var body: some View {
        ZStack {
            design.palette.surfaceSunken
            if let feed {
                LiveCameraPreview(feed: feed, fills: fills, onPictureSize: onPictureSize)
                    .id(ObjectIdentifier(feed))
                    .allowsHitTesting(false)
            } else if let session {
                VoiceCameraPreview(session: session)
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

/// The floating preview: large, first in the top right corner, above everything. It can be dragged anywhere between
/// the top and the control row or typed composer; a tap on the picture expands it.
struct VoiceVideoTile: View {
    let session: AVCaptureSession?
    var feed: (any LiveCameraFeed)?
    let isPaused: Bool
    let canSwitch: Bool
    let area: CGSize
    let bottomClearance: CGFloat
    /// Owned by the screen, so the place is kept while the preview is expanded or hidden.
    @Binding var position: VoiceVideoPreviewPosition
    /// Width over height of the picture a Live call sends. Owned by the screen, so the shape is known when the preview
    /// comes back.
    @Binding var pictureAspect: Double?
    let onExpand: () -> Void
    let onStop: () -> Void
    let onSwitch: () -> Void
    var onHidePreview: (() -> Void)?

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @GestureState private var dragTranslation: CGSize = .zero

    private var layout: VoiceVideoPreviewLayout {
        VoiceVideoPreviewLayout(
            areaWidth: Double(area.width), areaHeight: Double(area.height), bottomClearance: Double(bottomClearance),
            // A Live picture is drawn whole, so the tile takes its shape. A Realtime preview fills the 3:4 tile.
            pictureAspect: feed == nil ? nil : pictureAspect
        )
    }

    private func takePictureSize(_ size: CGSize) {
        guard size.width > 0, size.height > 0 else { return }
        pictureAspect = Double(size.width / size.height)
    }

    private func dragged(by translation: CGSize) -> VoiceVideoPreviewPosition {
        layout.position(from: position, byX: Double(translation.width), byY: Double(translation.height))
    }

    // Kept in small typed pieces: as one expression the compiler cannot type-check it in reasonable time.
    var body: some View {
        let center = layout.center(at: dragged(by: dragTranslation))
        picture
            .overlay(alignment: .topLeading) { liveDot }
            .overlay(alignment: .topTrailing) { expandButton }
            .overlay(alignment: .bottomLeading) { stopButton }
            .overlay(alignment: .bottom) { hideButton }
            .overlay(alignment: .bottomTrailing) { switchButton }
            .accessibilityElement(children: .contain)
            .accessibilityLabel(videoText(.videoPreview))
            .accessibilityAction(named: Text(videoText(.videoExpand)), onExpand)
            .gesture(drag)
            .position(x: CGFloat(center.x), y: CGFloat(center.y))
    }

    private var picture: some View {
        let shape = RoundedRectangle(cornerRadius: theme.radius.surface, style: .continuous)
        return VoiceVideoPicture(
            session: session, feed: feed, isPaused: isPaused,
            onPictureSize: { size in takePictureSize(size) }
        )
        .frame(width: CGFloat(layout.pictureWidth), height: CGFloat(layout.pictureHeight))
        .clipShape(shape)
        .shadow(
            color: Color.black.opacity(VoiceVideoMetrics.tileShadowOpacity),
            radius: VoiceVideoMetrics.tileShadowRadius, y: VoiceVideoMetrics.tileShadowY
        )
        .contentShape(shape)
        .onTapGesture(perform: onExpand)
        // The buttons keep their room when a small picture is narrower or shorter than they are.
        .frame(width: CGFloat(layout.width), height: CGFloat(layout.height))
    }

    private var expandButton: some View {
        JarvisVideoRoundButton(
            title: videoText(.videoExpand), systemImage: "arrow.up.left.and.arrow.down.right",
            diameter: VoiceVideoMetrics.expandMark, iconSize: VoiceVideoMetrics.expandMarkIcon,
            identifier: "voice.video.expand", action: onExpand
        )
        // The same moves as a drag, for VoiceOver.
        .accessibilityAction(named: Text(videoText(.videoMoveTopLeft))) { move(to: .topLeft) }
        .accessibilityAction(named: Text(videoText(.videoMoveTopRight))) { move(to: .topRight) }
        .accessibilityAction(named: Text(videoText(.videoMoveBottomLeft))) { move(to: .bottomLeft) }
        .accessibilityAction(named: Text(videoText(.videoMoveBottomRight))) { move(to: .bottomRight) }
        .padding(touchPadding(diameter: VoiceVideoMetrics.expandMark, inset: VoiceVideoMetrics.expandMarkInset))
    }

    private var stopButton: some View {
        JarvisVideoRoundButton(
            title: videoText(.videoStop), systemImage: "xmark",
            diameter: VoiceVideoMetrics.tileButton, identifier: "voice.video.stop", action: onStop
        )
        .padding(tileButtonPadding)
    }

    @ViewBuilder
    private var hideButton: some View {
        if let onHidePreview {
            JarvisVideoRoundButton(
                title: LiveVoiceCopy.hidePreview, systemImage: "eye.slash",
                diameter: VoiceVideoMetrics.tileButton, identifier: "voice.video.hide", action: onHidePreview
            )
            .padding(tileButtonPadding)
        }
    }

    @ViewBuilder
    private var switchButton: some View {
        if canSwitch {
            JarvisVideoRoundButton(
                title: videoText(.cameraSwitch), systemImage: "arrow.triangle.2.circlepath.camera",
                diameter: VoiceVideoMetrics.tileButton, identifier: "voice.video.switch", action: onSwitch
            )
            .padding(tileButtonPadding)
        }
    }

    private var drag: some Gesture {
        DragGesture(minimumDistance: VoiceVideoMetrics.dragDistance, coordinateSpace: .global)
            .updating($dragTranslation) { value, state, _ in state = value.translation }
            .onEnded { value in position = dragged(by: value.translation) }
    }

    private func move(to target: VoiceVideoPreviewPosition) {
        position = target
    }

    private var tileButtonPadding: CGFloat {
        touchPadding(diameter: VoiceVideoMetrics.tileButton, inset: VoiceVideoMetrics.tileButtonInset)
    }

    /// Pulls a 44 pt touch area back so the round button inside it sits `inset` from the corner of the picture.
    private func touchPadding(diameter: CGFloat, inset: CGFloat) -> CGFloat {
        inset + diameter / 2 - JarvisPictureMetrics.touchTarget / 2
    }

    private var liveDot: some View {
        Circle()
            .fill(design.palette.accent)
            .frame(width: VoiceVideoMetrics.liveDot, height: VoiceVideoMetrics.liveDot)
            .background(
                Circle()
                    .fill(design.palette.page.opacity(VoiceVideoMetrics.liveDotHaloOpacity))
                    .padding(-VoiceVideoMetrics.liveDotHalo)
            )
            .padding(VoiceVideoMetrics.liveDotInset)
            .accessibilityHidden(true)
    }
}

// MARK: - Expanded

/// The live video behind the whole call, edge to edge under the system bars and the controls.
struct VoiceFullScreenVideo: View {
    let session: AVCaptureSession?
    var feed: (any LiveCameraFeed)?
    let isPaused: Bool

    var body: some View {
        VoiceVideoPicture(session: session, feed: feed, isPaused: isPaused, fills: true)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
            .ignoresSafeArea()
    }
}

/// What lies on the full screen video above the call's controls: the live mark and state at the top, captions and
/// notices above the camera buttons. A swipe down on the picture, or Minimize, goes back to the small preview; the
/// camera and the call go on.
struct VoiceFullScreenVideoControls: View {
    /// The state line and, under it, captions and notices. The screen owns what they say.
    let status: AnyView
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

    @Environment(\.jarvisDesign) private var design

    var body: some View {
        ZStack {
            swipeSurface
            VStack(spacing: VoiceVideoMetrics.chromeGap) {
                if !isTyping {
                    HStack {
                        liveMark
                        Spacer(minLength: 0)
                    }
                    .allowsHitTesting(false)
                    status
                        .fixedSize(horizontal: false, vertical: true)
                        .allowsHitTesting(false)
                }
                Spacer(minLength: 0)
                // Large text or a long notice scrolls here, so the camera buttons never leave the screen.
                ViewThatFits(in: .vertical) {
                    notices
                    ScrollView { notices }.scrollBounceBehavior(.basedOnSize)
                }
                .layoutPriority(1)
                bar.fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, VoiceScreenMetrics.voiceVideoFrameInset)
            .padding(.top, VoiceVideoMetrics.markInset)
        }
        .accessibilityElement(children: .contain)
        .accessibilityAction(.escape, onMinimize)
    }

    private var swipeSurface: some View {
        Color.clear
            .contentShape(Rectangle())
            .onTapGesture {
                if isTyping { onDismissKeyboard() }
            }
            .gesture(
                DragGesture(minimumDistance: VoiceScreenMetrics.voiceVerticalSwipeDistance)
                    .onEnded { value in
                        let direction = VoiceVerticalSwipe(
                            translation: value.translation,
                            minimumDistance: VoiceScreenMetrics.voiceVerticalSwipeDistance
                        )
                        guard direction == .down else { return }
                        if isTyping { onDismissKeyboard() } else { onMinimize() }
                    }
            )
            .accessibilityElement()
            .accessibilityLabel(videoText(.videoPreview))
            .accessibilityIdentifier("voice.video.fullscreen")
            .accessibilityAction(named: Text(videoText(.videoSmaller)), onMinimize)
    }

    private var liveMark: some View {
        HStack(spacing: VoiceVideoMetrics.markGap) {
            Circle()
                .fill(design.palette.accent)
                .frame(width: VoiceVideoMetrics.markDot, height: VoiceVideoMetrics.markDot)
            Text(videoText(.videoLive))
                .font(JarvisFont.font(size: VoiceVideoMetrics.markFont, weight: .medium))
                .foregroundStyle(design.palette.ink)
        }
        .padding(.leading, VoiceVideoMetrics.markPaddingLeading)
        .padding(.trailing, VoiceVideoMetrics.markPaddingTrailing)
        .frame(height: VoiceVideoMetrics.markHeight)
        .background(design.palette.page.opacity(JarvisPictureMetrics.onVideoGroundOpacity), in: Capsule())
        .accessibilityElement(children: .combine)
    }

    /// One row when it fits; on a narrow phone or with large text the exits get their own row, then drop their words,
    /// so no button is ever cut off.
    private var bar: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: VoiceVideoMetrics.barGap) {
                cameraButtons
                Spacer(minLength: 0)
                wordExits
            }
            VStack(spacing: VoiceVideoMetrics.barGap) {
                HStack(spacing: VoiceVideoMetrics.barGap) {
                    cameraButtons
                    Spacer(minLength: 0)
                }
                HStack(spacing: VoiceVideoMetrics.barGap) {
                    Spacer(minLength: 0)
                    wordExits
                }
            }
            HStack(spacing: VoiceVideoMetrics.barGap) {
                cameraButtons
                Spacer(minLength: 0)
                iconExits
            }
        }
    }

    @ViewBuilder
    private var cameraButtons: some View {
        if canSwitch {
            JarvisVideoRoundButton(
                title: videoText(.cameraSwitch), systemImage: "arrow.triangle.2.circlepath.camera",
                identifier: "voice.video.switch", action: onSwitch
            )
        }
        if hasTorch {
            JarvisVideoRoundButton(
                title: videoText(.cameraLight),
                systemImage: isTorchOn ? "flashlight.on.fill" : "flashlight.off.fill",
                identifier: "voice.video.light", action: onTorch
            )
            .accessibilityAddTraits(isTorchOn ? .isSelected : [])
        }
        if let onHidePreview {
            JarvisVideoRoundButton(
                title: LiveVoiceCopy.hidePreview, systemImage: "eye.slash",
                identifier: "voice.video.hide", action: onHidePreview
            )
        }
    }

    @ViewBuilder
    private var wordExits: some View {
        JarvisVideoPillButton(
            title: videoText(.videoSmaller), systemImage: Self.minimizeImage,
            identifier: "voice.video.smaller", action: onMinimize
        )
        JarvisVideoPillButton(
            title: videoText(.videoStop), systemImage: "video.slash",
            identifier: "voice.video.stop", action: onStop
        )
    }

    @ViewBuilder
    private var iconExits: some View {
        JarvisVideoRoundButton(
            title: videoText(.videoSmaller), systemImage: Self.minimizeImage,
            identifier: "voice.video.smaller", action: onMinimize
        )
        JarvisVideoRoundButton(
            title: videoText(.videoStop), systemImage: "video.slash",
            identifier: "voice.video.stop", action: onStop
        )
    }

    private static let minimizeImage = "arrow.down.right.and.arrow.up.left"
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

/// A picture taken in the camera screen, shown in the window slot while it goes to Jarvis and after it was sent.
struct VoicePhotoWindow: View {
    let photo: Data
    let isSent: Bool
    let onClose: () -> Void

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @State private var image: UIImage?

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: theme.radius.surface, style: .continuous)
        ZStack {
            design.palette.surfaceSunken
            if let image {
                JarvisFilledPicture(image: image)
            }
        }
        .clipped()
        .clipShape(shape)
        .overlay(shape.strokeBorder(design.palette.lineStrong, lineWidth: VoiceVideoMetrics.tileRing))
        .overlay(alignment: .bottom) {
            HStack(spacing: VoiceVideoMetrics.barGap) {
                Text(videoText(isSent ? .photoSent : .photoSending))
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
        .accessibilityLabel(videoText(isSent ? .photoSent : .photoSending))
    }
}

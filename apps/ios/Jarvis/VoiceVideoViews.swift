import AVFoundation
import JarvisCore
import SwiftUI
import UIKit

// ScreenPhoneLiveVideo: the live video in Voice. A small floating preview, the same video expanded in the window
// slot, the message frame for a camera that is starting, refused or unavailable, and the window that holds a picture
// taken in the camera screen. The screen (`VoiceScreenView`) decides which one is shown.

enum VoiceVideoMode: Equatable {
    case none, small, expanded, starting, refused, unavailable
}

private enum VoiceVideoMetrics {
    static let tileWidth: CGFloat = 132
    static let tileHeight: CGFloat = 176
    static let tileTop: CGFloat = 6
    static let tileTrailing: CGFloat = 12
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

/// What the camera sees. The simulator has no camera, so a fixture shows a drawn stand-in (`session` is nil there).
private struct VoiceVideoPicture: View {
    let session: AVCaptureSession?
    let isPaused: Bool

    @Environment(\.jarvisDesign) private var design

    var body: some View {
        ZStack {
            design.palette.surfaceSunken
            if let session {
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

/// The small preview: 132 x 176, in the top right corner, floating above everything. It can be dragged anywhere
/// between the top and the control row; a tap on the picture expands it.
struct VoiceVideoTile: View {
    let session: AVCaptureSession?
    let isPaused: Bool
    let canSwitch: Bool
    let area: CGSize
    let bottomClearance: CGFloat
    let onExpand: () -> Void
    let onStop: () -> Void
    let onSwitch: () -> Void

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @State private var offset: CGSize = .zero
    @GestureState private var dragTranslation: CGSize = .zero

    private var origin: CGPoint {
        CGPoint(
            x: area.width - VoiceVideoMetrics.tileTrailing - VoiceVideoMetrics.tileWidth / 2,
            y: VoiceVideoMetrics.tileTop + VoiceVideoMetrics.tileHeight / 2
        )
    }

    private func clamped(_ proposed: CGSize) -> CGSize {
        let halfWidth = VoiceVideoMetrics.tileWidth / 2
        let halfHeight = VoiceVideoMetrics.tileHeight / 2
        let lowestY = max(halfHeight, area.height - bottomClearance - halfHeight)
        let x = min(max(origin.x + proposed.width, halfWidth), area.width - halfWidth)
        let y = min(max(origin.y + proposed.height, halfHeight), lowestY)
        return CGSize(width: x - origin.x, height: y - origin.y)
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: theme.radius.surface, style: .continuous)
        let moved = clamped(CGSize(
            width: offset.width + dragTranslation.width, height: offset.height + dragTranslation.height
        ))
        VoiceVideoPicture(session: session, isPaused: isPaused)
            .frame(width: VoiceVideoMetrics.tileWidth, height: VoiceVideoMetrics.tileHeight)
            .clipShape(shape)
            .overlay(shape.strokeBorder(design.palette.lineStrong, lineWidth: VoiceVideoMetrics.tileRing))
            .shadow(
                color: Color.black.opacity(VoiceVideoMetrics.tileShadowOpacity),
                radius: VoiceVideoMetrics.tileShadowRadius, y: VoiceVideoMetrics.tileShadowY
            )
            .contentShape(shape)
            .onTapGesture(perform: onExpand)
            .overlay(alignment: .topLeading) { liveDot }
            .overlay(alignment: .topTrailing) {
                JarvisVideoRoundButton(
                    title: videoText(.videoExpand), systemImage: "arrow.up.left.and.arrow.down.right",
                    diameter: VoiceVideoMetrics.expandMark, iconSize: VoiceVideoMetrics.expandMarkIcon,
                    identifier: "voice.video.expand", action: onExpand
                )
                .padding(touchPadding(diameter: VoiceVideoMetrics.expandMark, inset: VoiceVideoMetrics.expandMarkInset))
            }
            .overlay(alignment: .bottomLeading) {
                JarvisVideoRoundButton(
                    title: videoText(.videoStop), systemImage: "video.slash",
                    diameter: VoiceVideoMetrics.tileButton, identifier: "voice.video.stop", action: onStop
                )
                .padding(touchPadding(diameter: VoiceVideoMetrics.tileButton, inset: VoiceVideoMetrics.tileButtonInset))
            }
            .overlay(alignment: .bottomTrailing) {
                if canSwitch {
                    JarvisVideoRoundButton(
                        title: videoText(.cameraSwitch), systemImage: "arrow.triangle.2.circlepath.camera",
                        diameter: VoiceVideoMetrics.tileButton, identifier: "voice.video.switch", action: onSwitch
                    )
                    .padding(touchPadding(diameter: VoiceVideoMetrics.tileButton, inset: VoiceVideoMetrics.tileButtonInset))
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityLabel(videoText(.videoPreview))
            .accessibilityAction(named: Text(videoText(.videoExpand)), onExpand)
            .gesture(
                DragGesture(minimumDistance: VoiceVideoMetrics.dragDistance, coordinateSpace: .global)
                    .updating($dragTranslation) { value, state, _ in state = value.translation }
                    .onEnded { value in
                        offset = clamped(CGSize(
                            width: offset.width + value.translation.width,
                            height: offset.height + value.translation.height
                        ))
                    }
            )
            .position(x: origin.x + moved.width, y: origin.y + moved.height)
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

/// The video in the window slot, with the live mark top left and the buttons along the bottom.
struct VoiceVideoFrame: View {
    let session: AVCaptureSession?
    let isPaused: Bool
    let canSwitch: Bool
    let hasTorch: Bool
    let isTorchOn: Bool
    let onSwitch: () -> Void
    let onTorch: () -> Void
    let onSmaller: () -> Void
    let onStop: () -> Void

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: theme.radius.surface, style: .continuous)
        VoiceVideoPicture(session: session, isPaused: isPaused)
            .clipShape(shape)
            .overlay(shape.strokeBorder(design.palette.lineStrong, lineWidth: VoiceVideoMetrics.tileRing))
            .contentShape(shape)
            .onTapGesture(perform: onSmaller)
            .overlay(alignment: .topLeading) { liveMark.padding(VoiceVideoMetrics.markInset) }
            .overlay(alignment: .bottom) { bar }
            .accessibilityElement(children: .contain)
            .accessibilityLabel(videoText(.videoPreview))
            .accessibilityAction(named: Text(videoText(.videoSmaller)), onSmaller)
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

    /// The round buttons carry a 44 pt touch area around 36 pt of ground; pull the bar in so the ground sits 10 pt
    /// from the edges.
    private var bar: some View {
        HStack(spacing: VoiceVideoMetrics.barGap) {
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
            Spacer(minLength: 0)
            JarvisVideoPillButton(
                title: videoText(.videoSmaller), systemImage: "arrow.down.right.and.arrow.up.left",
                identifier: "voice.video.smaller", action: onSmaller
            )
            JarvisVideoPillButton(
                title: videoText(.videoStop), systemImage: "video.slash",
                identifier: "voice.video.stop", action: onStop
            )
        }
        .padding(.horizontal, VoiceVideoMetrics.barInset - (JarvisPictureMetrics.touchTarget - JarvisPictureMetrics.onVideoHeight) / 2)
        .padding(.bottom, VoiceVideoMetrics.barInset - (JarvisPictureMetrics.touchTarget - JarvisPictureMetrics.onVideoHeight) / 2)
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

/// A picture taken in the camera screen, held in the window slot until it goes to Jarvis with the next question.
struct VoicePhotoWindow: View {
    let photo: Data
    let onRemove: () -> Void

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @State private var image: UIImage?

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: theme.radius.surface, style: .continuous)
        ZStack {
            design.palette.surfaceSunken
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
                    .accessibilityHidden(true)
            }
        }
        .clipped()
        .clipShape(shape)
        .overlay(shape.strokeBorder(design.palette.lineStrong, lineWidth: VoiceVideoMetrics.tileRing))
        .overlay(alignment: .bottom) {
            HStack(spacing: VoiceVideoMetrics.barGap) {
                Text(videoText(.photoAttached))
                    .font(JarvisFont.font(size: JarvisPictureMetrics.onVideoLabel, weight: .medium))
                    .foregroundStyle(design.palette.ink)
                    .padding(.horizontal, JarvisPictureMetrics.onVideoPillPaddingX)
                    .frame(height: JarvisPictureMetrics.onVideoHeight)
                    .background(design.palette.page.opacity(JarvisPictureMetrics.onVideoGroundOpacity), in: Capsule())
                Spacer(minLength: 0)
                JarvisVideoPillButton(
                    title: videoText(.photoRemove), systemImage: "xmark",
                    identifier: "voice.photo.remove", action: onRemove
                )
            }
            .padding(VoiceVideoMetrics.barInset)
        }
        .task(id: photo.count) { image = JarvisPhotoEncoder.displayImage(from: photo) }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(videoText(.photoAttached))
    }
}

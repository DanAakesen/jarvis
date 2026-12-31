import JarvisCore
import SwiftUI

// Buttons that sit on a picture (ScreenPhoneCamera, ScreenPhoneLiveVideo): the round and pill buttons on the
// camera screen, the shutter, and the small round buttons on the live video. Every colour is a palette token, every
// number is below. They live here, outside the shared design layer, until they are proposed for it.

enum JarvisPictureMetrics {
    /// `surfaceRaised` at this opacity with a 1 pt `lineStrong` ring: the ground of a button on the camera screen.
    static let groundOpacity = 0.82
    static let litFillOpacity = 0.16
    static let litRingOpacity = 0.65
    static let ringWidth: CGFloat = 1
    static let disabledOpacity = 0.4

    static let roundDiameter: CGFloat = 52
    static let pillHeight: CGFloat = 52
    static let pillPaddingX: CGFloat = 20
    static let iconSize: CGFloat = 20
    static let labelSize: CGFloat = 16
    static let pillGap: CGFloat = 8
    /// The 44 pt pills of the upper row (flash) and the lens segments.
    static let compactHeight: CGFloat = 44
    static let compactLabelSize: CGFloat = 15
    static let compactPaddingX: CGFloat = 16
    static let segmentInset: CGFloat = 4
    static let segmentPaddingX: CGFloat = 14
    static let lensDot: CGFloat = 3
    static let lensDotInset: CGFloat = 3

    static let focusSize: CGFloat = 72
    static let focusStroke: CGFloat = 1.5
    static let focusDuration: Duration = .seconds(1)

    static let messageIcon: CGFloat = 34
    static let messageTitle: CGFloat = 16
    static let messageBody: CGFloat = 13
    static let messageGap: CGFloat = 6
    static let messageInset: CGFloat = 30

    static let shutterDiameter: CGFloat = 76
    static let shutterRing: CGFloat = 3
    static let shutterInset: CGFloat = 7
    static let shutterPressedScale: CGFloat = 0.9

    static let bareIcon: CGFloat = 20
    static let nearShadowOpacity = 0.73
    static let nearShadowRadius: CGFloat = 1.5
    static let nearShadowY: CGFloat = 1
    static let farShadowOpacity = 0.6
    static let farShadowRadius: CGFloat = 6
    static let farShadowY: CGFloat = 2

    /// The pill buttons and words on the live video: `page` at this opacity, 36 pt high.
    static let onVideoGroundOpacity = 0.78
    static let onVideoHeight: CGFloat = 36
    static let onVideoIcon: CGFloat = 17
    static let onVideoLabel: CGFloat = 13
    static let onVideoPillPaddingX: CGFloat = 14
    static let touchTarget: CGFloat = 44
}

extension View {
    /// The ground of a button on a picture. A lit button gets an accent tint and a 65% accent ring.
    func jarvisPictureGround<S: InsettableShape>(_ shape: S, isLit: Bool = false) -> some View {
        modifier(JarvisPictureGround(shape: shape, isLit: isLit))
    }
}

private struct JarvisPictureGround<S: InsettableShape>: ViewModifier {
    let shape: S
    let isLit: Bool
    @Environment(\.jarvisDesign) private var design

    func body(content: Content) -> some View {
        content
            .background {
                shape.fill(design.palette.surfaceRaised.opacity(JarvisPictureMetrics.groundOpacity))
                    .overlay { if isLit { shape.fill(design.palette.accent.opacity(JarvisPictureMetrics.litFillOpacity)) } }
            }
            .overlay {
                shape.strokeBorder(
                    isLit ? design.palette.accent.opacity(JarvisPictureMetrics.litRingOpacity) : design.palette.lineStrong,
                    lineWidth: JarvisPictureMetrics.ringWidth
                )
            }
            .jarvisMotion(.fast, value: isLit)
    }
}

/// A 52 pt round button on the camera picture.
struct JarvisPictureRoundButton: View {
    let title: String
    let systemImage: String
    var identifier = ""
    var isEnabled = true
    let action: () -> Void

    @Environment(\.jarvisDesign) private var design

    var body: some View {
        Button(action: action) {
            JarvisIcon(systemName: systemImage)
                .font(JarvisFont.font(size: JarvisPictureMetrics.iconSize, weight: .medium))
                .foregroundStyle(design.palette.ink)
                .frame(width: JarvisPictureMetrics.roundDiameter, height: JarvisPictureMetrics.roundDiameter)
                .jarvisPictureGround(Circle())
        }
        .buttonStyle(JarvisPressableRowButtonStyle())
        .disabled(!isEnabled)
        .opacity(isEnabled ? 1 : JarvisPictureMetrics.disabledOpacity)
        .accessibilityLabel(title)
        .accessibilityIdentifier(identifier)
    }
}

/// A pill on the camera picture. `.primary` is the one accent action of a screen; `.neutral` is the page ground.
struct JarvisPicturePillButton: View {
    enum Emphasis { case neutral, primary }

    let title: String
    var systemImage: String?
    var emphasis: Emphasis = .neutral
    /// A lit pill shows a state that is on (the flash set to On).
    var isLit = false
    var identifier = ""
    var isWide = false
    var isCompact = false
    var accessibilityTitle: String?
    var isEnabled = true
    let action: () -> Void

    @Environment(\.jarvisDesign) private var design

    private var foreground: Color {
        switch emphasis {
        case .neutral: isLit ? design.palette.accentInk : design.palette.ink
        case .primary: design.palette.onAccent
        }
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: JarvisPictureMetrics.pillGap) {
                if let systemImage {
                    JarvisIcon(systemName: systemImage)
                }
                Text(title)
            }
            .font(JarvisFont.font(
                size: isCompact ? JarvisPictureMetrics.compactLabelSize : JarvisPictureMetrics.labelSize,
                weight: .medium
            ))
            .foregroundStyle(foreground)
            .padding(.horizontal, isCompact ? JarvisPictureMetrics.compactPaddingX : JarvisPictureMetrics.pillPaddingX)
            .frame(maxWidth: isWide ? .infinity : nil)
            .frame(height: isCompact ? JarvisPictureMetrics.compactHeight : JarvisPictureMetrics.pillHeight)
            .background {
                if emphasis == .primary {
                    Capsule().fill(design.palette.accent)
                }
            }
            .modifier(JarvisPictureGroundIfNeutral(isNeutral: emphasis == .neutral, isLit: isLit))
        }
        .buttonStyle(JarvisPressableRowButtonStyle())
        .disabled(!isEnabled)
        .opacity(isEnabled ? 1 : JarvisPictureMetrics.disabledOpacity)
        .accessibilityLabel(accessibilityTitle ?? title)
        .accessibilityIdentifier(identifier)
    }
}

private struct JarvisPictureGroundIfNeutral: ViewModifier {
    let isNeutral: Bool
    let isLit: Bool

    @ViewBuilder
    func body(content: Content) -> some View {
        if isNeutral {
            content.jarvisPictureGround(Capsule(), isLit: isLit)
        } else {
            content
        }
    }
}

/// The shutter: a white ring and a white disc, white in every theme. The disc shrinks to 90% while it is pressed.
struct JarvisCameraShutter: View {
    let title: String
    var identifier = ""
    var isEnabled = true
    let action: () -> Void

    @GestureState private var isPressed = false

    var body: some View {
        Button(action: action) {
            ZStack {
                Circle().strokeBorder(Color.white, lineWidth: JarvisPictureMetrics.shutterRing)
                Circle()
                    .fill(Color.white)
                    .padding(JarvisPictureMetrics.shutterInset)
                    .scaleEffect(isPressed ? JarvisPictureMetrics.shutterPressedScale : 1)
                    .jarvisAnimation(.easeOut(duration: 0.12), value: isPressed)
            }
            .frame(width: JarvisPictureMetrics.shutterDiameter, height: JarvisPictureMetrics.shutterDiameter)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .simultaneousGesture(DragGesture(minimumDistance: 0).updating($isPressed) { _, state, _ in state = true })
        .disabled(!isEnabled)
        .opacity(isEnabled ? 1 : JarvisPictureMetrics.disabledOpacity)
        .accessibilityLabel(title)
        .accessibilityIdentifier(identifier)
    }
}

/// The zoom choices of the camera screen and the live video, the chosen one on `fillSelected`.
struct JarvisLensSegments: View {
    struct Item: Identifiable, Equatable {
        let id: String
        let label: String
        /// A dot under the label: what it frames is a lens's own picture, not a crop.
        var marksLens = false
        var spokenLabel: String?
    }

    let items: [Item]
    let selectedID: String
    let accessibilityTitle: String
    let onSelect: (String) -> Void

    @Environment(\.jarvisDesign) private var design

    var body: some View {
        HStack(spacing: 0) {
            ForEach(items) { item in
                let isSelected = item.id == selectedID
                Button { onSelect(item.id) } label: {
                    Text(item.label)
                        .font(JarvisFont.font(size: JarvisPictureMetrics.compactLabelSize, weight: .medium))
                        .foregroundStyle(isSelected ? design.palette.ink : design.palette.inkMuted)
                        .padding(.horizontal, JarvisPictureMetrics.segmentPaddingX)
                        .frame(minWidth: JarvisPictureMetrics.compactHeight - 2 * JarvisPictureMetrics.segmentInset)
                        .frame(height: JarvisPictureMetrics.compactHeight - 2 * JarvisPictureMetrics.segmentInset)
                        .background {
                            if isSelected { Capsule().fill(design.palette.fillSelected) }
                        }
                        .overlay(alignment: .bottom) {
                            if item.marksLens {
                                Circle()
                                    .fill(isSelected ? design.palette.ink : design.palette.inkMuted)
                                    .frame(width: JarvisPictureMetrics.lensDot, height: JarvisPictureMetrics.lensDot)
                                    .padding(.bottom, JarvisPictureMetrics.lensDotInset)
                            }
                        }
                        .contentShape(Capsule())
                }
                .buttonStyle(JarvisPressableRowButtonStyle())
                .accessibilityShowsLargeContentViewer()
                .accessibilityLabel(item.spokenLabel ?? item.label)
                .accessibilityIdentifier("camera.zoom.\(item.id)")
                .accessibilityAddTraits(isSelected ? .isSelected : [])
            }
        }
        .padding(JarvisPictureMetrics.segmentInset)
        .jarvisPictureGround(Capsule())
        .jarvisMotion(.fast, value: selectedID)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(accessibilityTitle)
    }
}

/// The zoom choices of the running camera. The chosen one reads what is framed now, also between two choices.
struct JarvisZoomSelector: View {
    let framing: CameraFraming
    let onSelect: (Double) -> Void

    var body: some View {
        // Five choices can outgrow a narrow screen; they then scroll rather than reach the controls beside them.
        ViewThatFits(in: .horizontal) {
            segments
            ScrollView(.horizontal) { segments }
                .scrollIndicators(.hidden)
        }
        // The segments keep their fixed height, so their text stops growing here.
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
    }

    private var segments: some View {
        // While video is paused none is selected, so tapping any of them asks the camera again.
        let selected = framing.isPaused ? nil : framing.range.selectedStep(at: framing.zoom)
        return JarvisLensSegments(
            items: framing.range.steps.map { step in
                let shown = step == selected ? framing.zoom : step.zoom
                return JarvisLensSegments.Item(
                    id: CameraZoom.label(step.zoom),
                    label: CameraZoom.label(shown) + (step == selected ? "×" : ""),
                    marksLens: framing.range.isLensFraming(shown),
                    spokenLabel: jarvisZoomSpoken(shown, isLens: framing.range.isLensFraming(shown))
                )
            },
            selectedID: selected.map { CameraZoom.label($0.zoom) } ?? "",
            accessibilityTitle: JarvisVoiceLocalization.string(.cameraZoom)
        ) { id in
            if let step = framing.range.steps.first(where: { CameraZoom.label($0.zoom) == id }) { onSelect(step.zoom) }
        }
    }
}

private func jarvisZoomSpoken(_ zoom: Double, isLens: Bool) -> String {
    JarvisVoiceLocalization.string(isLens ? .cameraLensZoom : .cameraCropZoom, zoom: zoom)
}

/// The zoom of the small video preview: the current ×, and a tap moves to the next choice. While video is paused it
/// warns instead: a tap asks again for a zoom the camera refused, or opens the expanded preview when the chosen one is
/// gone, so another zoom is only taken by its name.
struct JarvisVideoZoomButton: View {
    let framing: CameraFraming
    let onSelect: (Double) -> Void
    let onExpand: () -> Void

    var body: some View {
        Button {
            switch framing.compactTap {
            case let .select(zoom): onSelect(zoom)
            case .showChoices: onExpand()
            }
        } label: {
            Group {
                if !framing.isPaused {
                    Text(CameraZoom.label(framing.zoom) + "×")
                } else {
                    JarvisIcon(systemName: "exclamationmark.triangle")
                }
            }
            .font(JarvisFont.font(size: JarvisPictureMetrics.compactLabelSize, weight: .semibold))
            .foregroundStyle(Color.white)
            .jarvisOnVideoShadow()
            .frame(width: JarvisPictureMetrics.touchTarget, height: JarvisPictureMetrics.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(JarvisPressableRowButtonStyle())
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .accessibilityShowsLargeContentViewer()
        .accessibilityLabel(JarvisVoiceLocalization.string(.cameraZoom))
        .accessibilityValue(
            framing.unavailable.map { JarvisVoiceLocalization.string(.cameraZoomUnavailable, zoom: $0) }
                ?? framing.stalled.map { JarvisVoiceLocalization.string(.cameraZoomStalled, zoom: $0) }
                ?? jarvisZoomSpoken(framing.zoom, isLens: framing.range.isLensFraming(framing.zoom)))
        .accessibilityHint(framing.compactTap == .showChoices ? JarvisVoiceLocalization.string(.videoExpand) : "")
        .accessibilityIdentifier("voice.video.zoom")
    }
}

/// Where a tap asked the camera to focus.
struct JarvisFocusMark: Equatable {
    let point: CGPoint
    private let id = UUID()

    init(point: CGPoint) {
        self.point = point
    }
}

extension View {
    /// Rings the focused point for a moment; a new tap moves the ring.
    func jarvisFocusRing(_ mark: Binding<JarvisFocusMark?>) -> some View {
        modifier(JarvisFocusRing(mark: mark))
    }
}

private struct JarvisFocusRing: ViewModifier {
    @Binding var mark: JarvisFocusMark?

    func body(content: Content) -> some View {
        content
            .overlay {
                if let mark {
                    Circle()
                        .strokeBorder(Color.white, lineWidth: JarvisPictureMetrics.focusStroke)
                        .frame(width: JarvisPictureMetrics.focusSize, height: JarvisPictureMetrics.focusSize)
                        .position(mark.point)
                        .allowsHitTesting(false)
                        .transition(.opacity)
                }
            }
            .jarvisMotion(.fast, value: mark)
            .task(id: mark) {
                guard mark != nil else { return }
                try? await Task.sleep(for: JarvisPictureMetrics.focusDuration)
                // A cancelled wait belongs to an earlier ring; the newer one has its own.
                if !Task.isCancelled { mark = nil }
            }
    }
}

/// The centred message of a picture that is not there: an icon, a title and a line of explanation.
struct JarvisPictureMessage: View {
    let systemImage: String
    let title: String
    var message: String?

    @Environment(\.jarvisDesign) private var design

    var body: some View {
        VStack(spacing: JarvisPictureMetrics.messageGap) {
            JarvisIcon(systemName: systemImage)
                .font(JarvisFont.font(size: JarvisPictureMetrics.messageIcon))
                .foregroundStyle(design.palette.inkFaint)
            Text(title)
                .font(JarvisFont.font(size: JarvisPictureMetrics.messageTitle, weight: .semibold))
                .foregroundStyle(design.palette.ink)
            if let message {
                Text(message)
                    .font(JarvisFont.font(size: JarvisPictureMetrics.messageBody))
                    .foregroundStyle(design.palette.inkMuted)
            }
        }
        .multilineTextAlignment(.center)
        .padding(.horizontal, JarvisPictureMetrics.messageInset)
        .accessibilityElement(children: .combine)
    }
}

extension View {
    /// Keeps white icons and words readable over any video, without a box behind them.
    func jarvisOnVideoShadow(_ isOn: Bool = true) -> some View {
        shadow(
            color: Color.black.opacity(isOn ? JarvisPictureMetrics.nearShadowOpacity : 0),
            radius: JarvisPictureMetrics.nearShadowRadius, y: JarvisPictureMetrics.nearShadowY
        )
        .shadow(
            color: Color.black.opacity(isOn ? JarvisPictureMetrics.farShadowOpacity : 0),
            radius: JarvisPictureMetrics.farShadowRadius, y: JarvisPictureMetrics.farShadowY
        )
    }
}

/// A bare icon on the live video: white with a drop shadow, in a 44 pt touch area. A lit one takes the accent.
struct JarvisVideoBareButton: View {
    let title: String
    let systemImage: String
    var iconSize = JarvisPictureMetrics.bareIcon
    var isLit = false
    var identifier = ""
    let action: () -> Void

    @Environment(\.jarvisDesign) private var design

    var body: some View {
        Button(action: action) {
            JarvisIcon(systemName: systemImage)
                .font(JarvisFont.font(size: iconSize, weight: .medium))
                .foregroundStyle(isLit ? design.palette.accent : Color.white)
                .jarvisOnVideoShadow()
                .frame(width: JarvisPictureMetrics.touchTarget, height: JarvisPictureMetrics.touchTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(JarvisPressableRowButtonStyle())
        .jarvisMotion(.fast, value: isLit)
        .accessibilityLabel(title)
        .accessibilityIdentifier(identifier)
    }
}

/// A pill with words on the live video ("Minimize", "Stop camera"): 36 pt high, in a 44 pt touch area.
struct JarvisVideoPillButton: View {
    let title: String
    let systemImage: String
    var identifier = ""
    let action: () -> Void

    @Environment(\.jarvisDesign) private var design

    var body: some View {
        Button(action: action) {
            HStack(spacing: JarvisPictureMetrics.pillGap) {
                JarvisIcon(systemName: systemImage)
                    .font(JarvisFont.font(size: JarvisPictureMetrics.onVideoIcon, weight: .medium))
                Text(title)
                    .font(JarvisFont.font(size: JarvisPictureMetrics.onVideoLabel, weight: .medium))
                    .lineLimit(1)
            }
            .foregroundStyle(design.palette.ink)
            .padding(.horizontal, JarvisPictureMetrics.onVideoPillPaddingX)
            .frame(height: JarvisPictureMetrics.onVideoHeight)
            .background(design.palette.page.opacity(JarvisPictureMetrics.onVideoGroundOpacity), in: Capsule())
            .frame(minHeight: JarvisPictureMetrics.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(JarvisPressableRowButtonStyle())
        .accessibilityLabel(title)
        .accessibilityIdentifier(identifier)
    }
}

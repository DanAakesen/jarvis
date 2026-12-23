import JarvisCore
import SwiftUI

// The pieces of the phone Voice screen (ScreenVoicePhone, ScreenVoicePhoneStates). They take their colours from the
// design palette and their numbers from `VoiceDesign`; the screen puts them together.

enum VoiceTone {
    case neutral, accent, caution, critical
}

/// The orb, on the filament renderer. It feeds the live level every frame while the orb moves and holds still while
/// it is covered.
struct VoiceOrbView: View {
    let model: VoiceScreenModel
    let diameter: CGFloat
    let isPaused: Bool

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisDesign) private var design
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let colors = JarvisFilamentOrbColors(tokens: design.palette.tokens(colorScheme))
        TimelineView(.animation(minimumInterval: 1.0 / 30, paused: isPaused || reduceMotion)) { _ in
            JarvisFilamentOrb(
                state: model.orbState,
                audioLevel: model.orbAudioLevel(),
                isMicMuted: model.isMuted,
                colors: colors,
                isPaused: isPaused
            )
        }
        .frame(width: diameter, height: diameter)
    }
}

/// The line under the orb: a 6 pt dot in the state's colour, the state, the model that is running, an optional faint
/// detail ("try 2 of 8") and, while the screen is shared, what is being shared. While the camera is shown it drops the
/// dot, icon and model; over the full screen picture it is a small pill led by a waveform.
struct VoiceStateLine: View {
    enum Style {
        case detailed, plain, pill
    }

    var style: Style = .detailed
    let text: String
    /// The voice model the call resolved to ("Realtime 2.1" or "Live 1.2"), faint beside the state.
    var model: String?
    var detail: String?
    var sharing: String?
    /// "Camera on" (or "Camera paused") after a thin divider while the live video runs.
    var cameraNote: String?
    let tone: VoiceTone
    var isWaiting = false
    /// The looping icon for the state (listening, thinking, speaking, connecting); nil keeps the plain dot.
    var live: JarvisLiveIcon.Kind?
    /// A tool runs: the moving wrench of a running tool in Chat stands in for the state's icon.
    var isWorking = false
    var isAnimated = true
    /// The line lies on the live video: it gets a ground just around its words.
    var isOnPicture = false

    @Environment(\.jarvisDesign) private var design

    private var dot: Color {
        switch tone {
        case .neutral: design.palette.inkFaint
        case .accent: design.palette.accent
        case .caution: design.palette.caution
        case .critical: design.palette.critical
        }
    }

    var body: some View {
        HStack(spacing: VoiceDesign.stateGap) {
            leadingMark
            Text(text)
                .jarvisShimmer(isActive: isWaiting)
                .foregroundStyle(style == .pill ? design.palette.ink : design.palette.inkMuted)
            if style == .detailed, let model {
                Text(model).foregroundStyle(design.palette.inkFaint)
            }
            if let detail {
                Text(detail).foregroundStyle(design.palette.inkFaint)
            }
            if let sharing {
                HStack(spacing: VoiceDesign.pagerGap) {
                    JarvisIcon(.rectangleOnRectangle).foregroundStyle(design.palette.accent)
                    Text(sharing)
                }
                .foregroundStyle(design.palette.inkMuted)
                .jarvisPadding(.leading, .small)
            }
            if let cameraNote {
                Rectangle()
                    .fill(design.palette.lineStrong)
                    .frame(width: VoiceDesign.controlRingWidth, height: VoiceDesign.stateDividerHeight)
                    .accessibilityHidden(true)
                HStack(spacing: VoiceDesign.pagerGap) {
                    JarvisIcon(.videoFill).foregroundStyle(design.palette.accent)
                    Text(cameraNote)
                }
                .foregroundStyle(design.palette.inkMuted)
            }
        }
        .font(JarvisFont.font(size: style == .detailed ? VoiceDesign.stateFontSize : VoiceDesign.stateCameraFontSize))
        .lineLimit(2)
        .multilineTextAlignment(.center)
        .padding(.vertical, VoiceDesign.stateVerticalPadding)
        .padding(.horizontal, VoiceDesign.stateHorizontalPadding)
        .background {
            if style == .pill {
                Capsule().fill(design.palette.page.opacity(JarvisPictureMetrics.onVideoGroundOpacity))
            }
        }
        .modifier(VoiceTextGround(isOn: isOnPicture && style != .pill))
        // Reserved, comfortably spaced full-width row so Working / live state never collides with visuals or captions.
        .frame(maxWidth: .infinity, minHeight: VoiceDesign.stateRowMinHeight, alignment: .center)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.updatesFrequently)
        .accessibilityIdentifier("voice.state")
    }

    @ViewBuilder
    private var leadingMark: some View {
        if style != .plain, isWorking {
            JarvisToolActivityIcon(kind: .generic, status: .running)
        } else if style == .pill {
            JarvisIcon(systemName: "waveform")
                .foregroundStyle(tone == .neutral ? design.palette.accent : dot)
                .accessibilityHidden(true)
        } else if style == .detailed, let live {
            JarvisLiveIcon(kind: live, size: VoiceDesign.stateLiveIcon, isAnimated: isAnimated)
        } else if style == .detailed {
            Circle()
                .fill(dot)
                .frame(width: VoiceDesign.stateDot, height: VoiceDesign.stateDot)
                .jarvisMotion(.base, value: tone)
                .accessibilityHidden(true)
        }
    }
}

/// The ground under words that lie on the live video; nothing elsewhere.
struct VoiceTextGround: ViewModifier {
    let isOn: Bool
    @Environment(\.jarvisTheme) private var theme

    @ViewBuilder
    func body(content: Content) -> some View {
        if isOn {
            content.jarvisPictureGround(RoundedRectangle(cornerRadius: theme.radius.surface, style: .continuous))
        } else {
            content
        }
    }
}

/// A caution or critical note under the state line, with an optional small action and, beside it, an optional second.
struct VoiceMessageBox: View {
    let tone: VoiceTone
    let text: String
    var actionTitle: String?
    var actionIdentifier = ""
    var action: (() -> Void)?
    var secondActionTitle: String?
    var secondActionIdentifier = ""
    var secondAction: (() -> Void)?

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private var color: Color { tone == .critical ? design.palette.critical : design.palette.caution }

    var body: some View {
        VStack(alignment: .leading, spacing: VoiceDesign.pagerGap) {
            HStack(alignment: .firstTextBaseline, spacing: VoiceDesign.stateGap) {
                JarvisIcon(.exclamationmarkTriangle).foregroundStyle(color)
                Text(text).foregroundStyle(design.palette.ink)
            }
            if (actionTitle != nil && action != nil) || (secondActionTitle != nil && secondAction != nil) {
                HStack(spacing: VoiceDesign.stateGap) {
                    if let actionTitle, let action {
                        JarvisLabelledButton(title: actionTitle, identifier: actionIdentifier, isCompact: true, action: action)
                    }
                    if let secondActionTitle, let secondAction {
                        JarvisLabelledButton(
                            title: secondActionTitle, identifier: secondActionIdentifier, isCompact: true,
                            action: secondAction
                        )
                    }
                }
            }
        }
        .font(JarvisFont.font(size: VoiceDesign.messageFontSize))
        .multilineTextAlignment(.leading)
        .padding(.horizontal, VoiceDesign.messagePaddingX)
        .padding(.vertical, VoiceDesign.messagePaddingY)
        .background {
            let shape = RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
            shape.fill(design.palette.surfaceRaised)
                .overlay(shape.fill(color.opacity(VoiceDesign.messageTint)))
                .overlay(shape.strokeBorder(color.opacity(VoiceDesign.messageRing), lineWidth: VoiceDesign.controlRingWidth))
        }
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.updatesFrequently)
    }
}

enum VoiceButtonTone {
    case normal, on, caution
}

/// One of the round 52 pt buttons under the captions: surface fill, a 1 pt ring; lit in the accent (captions on) or
/// caution (muted).
struct VoiceRoundButton: View {
    let title: String
    var systemImage: String?
    var text: String?
    var tone: VoiceButtonTone = .normal
    var isEnabled = true
    var identifier = ""
    /// The smaller buttons used while the camera is shown.
    var isCompact = false
    let action: () -> Void

    @Environment(\.jarvisDesign) private var design

    private var size: CGFloat { isCompact ? VoiceDesign.compactControlSize : VoiceDesign.controlSize }

    private var lit: Color {
        tone == .caution ? design.palette.caution : design.palette.accent
    }

    private var foreground: Color {
        switch tone {
        case .normal: design.palette.ink
        case .on: design.palette.accentInk
        case .caution: design.palette.caution
        }
    }

    var body: some View {
        Button(action: action) {
            ZStack {
                if let systemImage {
                    JarvisIcon(systemName: systemImage)
                        .font(JarvisFont.font(size: VoiceDesign.controlIconSize, weight: .medium))
                } else if let text {
                    Text(text).font(JarvisFont.font(size: VoiceDesign.controlFontSize, weight: .semibold))
                }
            }
            .foregroundStyle(foreground)
            .frame(width: size, height: size)
            .voiceControlSurface(Circle(), tone: tone, lit: lit)
        }
        .buttonStyle(JarvisPressableRowButtonStyle())
        .disabled(!isEnabled)
        .opacity(isEnabled ? 1 : VoiceDesign.controlDisabledOpacity)
        .jarvisMotion(.base, value: isEnabled)
        .accessibilityLabel(title)
        .accessibilityIdentifier(identifier)
        .accessibilityAddTraits(tone == .normal ? [] : .isSelected)
    }
}

/// The End pill: a cross and the word, in the same surface as the round buttons. When the row inside the page margin
/// has no room for the word (very large text), the pill keeps the cross alone; its label stays "End". While the camera
/// is shown it is a compact round hang-up icon.
struct VoiceEndButton: View {
    let title: String
    var isEnabled = true
    var isCompact = false
    let action: () -> Void

    @Environment(\.jarvisDesign) private var design

    var body: some View {
        Button(action: action) {
            if isCompact {
                JarvisIcon(systemName: "phone.down.fill")
                    .font(JarvisFont.font(size: VoiceDesign.controlIconSize, weight: .medium))
                    .foregroundStyle(design.palette.critical)
                    .frame(width: VoiceDesign.compactControlSize, height: VoiceDesign.compactControlSize)
                    .voiceControlSurface(Circle(), tone: .normal, lit: design.palette.accent)
            } else {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: VoiceDesign.endGap) {
                        JarvisIcon(.xmark)
                        Text(title).lineLimit(1)
                    }
                    JarvisIcon(.xmark)
                }
                .font(JarvisFont.font(size: VoiceDesign.endFontSize, weight: .medium))
                .foregroundStyle(design.palette.ink)
                .padding(.leading, VoiceDesign.endPaddingLeading)
                .padding(.trailing, VoiceDesign.endPaddingTrailing)
                .frame(height: VoiceDesign.controlSize)
                .voiceControlSurface(Capsule(), tone: .normal, lit: design.palette.accent)
            }
        }
        .buttonStyle(JarvisPressableRowButtonStyle())
        .disabled(!isEnabled)
        .padding(.leading, VoiceDesign.endLeading)
        .accessibilityLabel(title)
        .accessibilityIdentifier("voice.end")
    }
}

private extension View {
    func voiceControlSurface<S: InsettableShape>(_ shape: S, tone: VoiceButtonTone, lit: Color) -> some View {
        modifier(VoiceControlSurface(shape: shape, tone: tone, lit: lit))
    }
}

private struct VoiceControlSurface<S: InsettableShape>: ViewModifier {
    let shape: S
    let tone: VoiceButtonTone
    let lit: Color
    @Environment(\.jarvisDesign) private var design

    func body(content: Content) -> some View {
        content
            .background {
                shape.fill(design.palette.surfaceRaised.opacity(VoiceDesign.controlFill))
                    .overlay { if tone != .normal { shape.fill(lit.opacity(VoiceDesign.controlOnFill)) } }
            }
            .overlay {
                shape.strokeBorder(
                    tone == .normal ? design.palette.lineStrong : lit.opacity(VoiceDesign.controlOnRing),
                    lineWidth: VoiceDesign.controlRingWidth
                )
            }
            .jarvisMotion(.fast, value: tone)
    }
}

/// Action row beneath a Voice window: optional secondary control (such as "Show values" for charts), page dots when
/// several windows are open, and "Close content". Adapts cleanly on narrow widths and large Dynamic Type while keeping
/// full touch targets.
struct VoiceWindowPager: View {
    let count: Int
    let selectedIndex: Int
    var secondaryTitle: String? = nil
    var secondarySystemImage: String? = nil
    var secondaryIdentifier: String? = nil
    var onSecondary: (() -> Void)? = nil
    let closeTitle: String
    let onClose: () -> Void

    @Environment(\.jarvisDesign) private var design

    var body: some View {
        VStack(spacing: 0) {
            hairline
            ViewThatFits(in: .horizontal) {
                singleRow
                stackedRow
            }
            .padding(.horizontal, VoiceDesign.pagerHorizontalInset)
            .padding(.vertical, VoiceDesign.pagerVerticalPadding)
            .frame(maxWidth: .infinity, minHeight: VoiceDesign.pagerHeight)
            hairline
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("voice.window.pager")
    }

    private var hairline: some View {
        Rectangle()
            .fill(design.palette.line)
            .frame(height: VoiceDesign.hairlineThickness)
            .padding(.horizontal, VoiceDesign.windowInset)
            .accessibilityHidden(true)
    }

    @ViewBuilder
    private var singleRow: some View {
        if secondaryTitle == nil {
            HStack(spacing: CGFloat(JarvisDesignTokens.Space.s2)) {
                if count > 1 {
                    // Reserve symmetric width for Close so centered dots only use singleRow when they clear Close
                    // on both sides; otherwise ViewThatFits falls back without overlap.
                    closeButton(identifier: nil)
                        .fixedSize(horizontal: true, vertical: false)
                        .hidden()
                        .accessibilityHidden(true)
                        .allowsHitTesting(false)
                    Spacer(minLength: CGFloat(JarvisDesignTokens.Space.s2))
                    dots.fixedSize(horizontal: true, vertical: false)
                    Spacer(minLength: CGFloat(JarvisDesignTokens.Space.s2))
                } else {
                    Spacer(minLength: 0)
                }
                closeButton(identifier: "voice.window.close").fixedSize(horizontal: true, vertical: false)
            }
        } else {
            HStack(spacing: CGFloat(JarvisDesignTokens.Space.s2)) {
                secondaryButton.fixedSize(horizontal: true, vertical: false)
                Spacer(minLength: CGFloat(JarvisDesignTokens.Space.s2))
                if count > 1 {
                    dots.fixedSize(horizontal: true, vertical: false)
                    Spacer(minLength: CGFloat(JarvisDesignTokens.Space.s2))
                }
                closeButton(identifier: "voice.window.close").fixedSize(horizontal: true, vertical: false)
            }
        }
    }

    @ViewBuilder
    private var stackedRow: some View {
        if secondaryTitle != nil {
            ViewThatFits(in: .horizontal) {
                VStack(spacing: CGFloat(JarvisDesignTokens.Space.s1)) {
                    if count > 1 { dotsRow }
                    HStack(spacing: CGFloat(JarvisDesignTokens.Space.s2)) {
                        secondaryButton.fixedSize(horizontal: true, vertical: false)
                        Spacer(minLength: CGFloat(JarvisDesignTokens.Space.s2))
                        closeButton(identifier: "voice.window.close").fixedSize(horizontal: true, vertical: false)
                    }
                }
                // At Accessibility Large, pair non-truncating secondary + dots on line 1 when both fit cleanly so
                // the chart keeps full plot and axis height above the pager.
                VStack(spacing: 0) {
                    HStack(spacing: CGFloat(JarvisDesignTokens.Space.s2)) {
                        secondaryButton.fixedSize(horizontal: true, vertical: false)
                        Spacer(minLength: CGFloat(JarvisDesignTokens.Space.s2))
                        if count > 1 { dots.fixedSize(horizontal: true, vertical: false) }
                    }
                    closeButton(identifier: "voice.window.close")
                        .fixedSize(horizontal: true, vertical: false)
                        .frame(maxWidth: .infinity, alignment: .trailing)
                }
                // AX4/AX5, long localized labels, or many windows: separate dots, secondary and Close onto full-width
                // rows so localized Show values never truncates and both actions stay hittable inside the pager.
                VStack(spacing: CGFloat(JarvisDesignTokens.Space.s1)) {
                    if count > 1 { dotsRow }
                    secondaryButton.frame(maxWidth: .infinity, alignment: .leading)
                    closeButton(identifier: "voice.window.close").frame(maxWidth: .infinity, alignment: .trailing)
                }
            }
        } else {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: CGFloat(JarvisDesignTokens.Space.s2)) {
                    if count > 1 { dots.fixedSize(horizontal: true, vertical: false) }
                    Spacer(minLength: CGFloat(JarvisDesignTokens.Space.s2))
                    closeButton(identifier: "voice.window.close").fixedSize(horizontal: true, vertical: false)
                }
                VStack(spacing: CGFloat(JarvisDesignTokens.Space.s1)) {
                    if count > 1 { dotsRow }
                    closeButton(identifier: "voice.window.close").frame(maxWidth: .infinity, alignment: .trailing)
                }
            }
        }
    }

    private var dotsRow: some View {
        ViewThatFits(in: .horizontal) {
            dots.fixedSize(horizontal: true, vertical: false)
            Text("\(selectedIndex + 1)/\(count)")
                .font(JarvisFont.font(.micro, mono: true))
                .foregroundStyle(design.palette.inkFaint)
                .fixedSize(horizontal: true, vertical: false)
                .accessibilityHidden(true)
        }
    }

    private var dots: some View {
        HStack(spacing: VoiceDesign.pagerGap) {
            ForEach(0..<count, id: \.self) { index in
                Capsule()
                    .fill(index == selectedIndex ? design.palette.accent : design.palette.lineStrong)
                    .frame(width: index == selectedIndex ? VoiceDesign.pagerDotSelectedWidth : VoiceDesign.pagerDot,
                           height: VoiceDesign.pagerDot)
            }
        }
        .jarvisMotion(.base, value: selectedIndex)
        .accessibilityHidden(true)
    }

    @ViewBuilder
    private var secondaryButton: some View {
        if let secondaryTitle, let onSecondary {
            JarvisLabelledButton(
                title: secondaryTitle,
                systemImage: secondarySystemImage ?? "chevron.down",
                identifier: secondaryIdentifier ?? "voice.window.values",
                isCompact: true,
                role: .ghost,
                action: onSecondary
            )
        }
    }

    private func closeButton(identifier: String?) -> some View {
        JarvisLabelledButton(
            title: closeTitle,
            systemImage: "xmark",
            identifier: identifier,
            isCompact: true,
            role: .ghost,
            action: onClose
        )
    }
}

/// What a row of the plus sheet does.
struct VoicePlusRow: Identifiable {
    let id: String
    let title: String
    let systemImage: String
    var isDisabled = false
    var isOn = false
    let action: () -> Void
}

/// The plus sheet (`.jv-vx__menu` on the phone): a bottom sheet with a grabber and rows of 46 pt, no scrim. After a
/// window has been shown, an expandable "Windows" row lists them.
struct VoicePlusSheet: View {
    let rows: [VoicePlusRow]
    let windowsTitle: String
    let windows: [VoiceWindowRow]
    let selectedWindowID: String?
    let onWindow: (String) -> Void
    let onClose: () -> Void

    @Environment(\.jarvisDesign) private var design
    @State private var windowsExpanded = false

    var body: some View {
        VStack(spacing: 0) {
            Capsule()
                .fill(design.palette.lineStrong)
                .frame(width: VoiceDesign.sheetGrabberWidth, height: VoiceDesign.sheetGrabberHeight)
                .padding(.top, VoiceDesign.sheetGrabberTop)
                .padding(.bottom, VoiceDesign.sheetGrabberBottom)
                .accessibilityHidden(true)
            ForEach(rows) { row in
                rowButton(title: row.title, systemImage: row.systemImage, isOn: row.isOn, isDisabled: row.isDisabled) {
                    row.action()
                    onClose()
                }
                .accessibilityIdentifier("voice.plus.\(row.id)")
            }
            if !windows.isEmpty {
                Rectangle().fill(design.palette.line).frame(height: VoiceDesign.controlRingWidth)
                    .padding(.vertical, VoiceDesign.pagerGap)
                Button {
                    windowsExpanded.toggle()
                } label: {
                    HStack(spacing: VoiceDesign.sheetRowGap) {
                        JarvisIcon(.rectangleOnRectangle).frame(width: VoiceDesign.sheetRowIconWidth)
                        Text(windowsTitle)
                        Spacer(minLength: 0)
                        Text("\(windows.count)").foregroundStyle(design.palette.inkFaint)
                        JarvisIcon(.chevronRight).foregroundStyle(design.palette.inkFaint)
                            .rotationEffect(.degrees(windowsExpanded ? 90 : 0))
                    }
                    .font(JarvisFont.font(size: VoiceDesign.sheetRowFontSize))
                    .foregroundStyle(design.palette.ink)
                    .frame(minHeight: VoiceDesign.sheetRowHeight)
                }
                .buttonStyle(JarvisPressableRowButtonStyle())
                .accessibilityIdentifier("voice.plus.windows")
                if windowsExpanded {
                    ForEach(windows) { window in
                        rowButton(
                            title: window.title,
                            systemImage: window.id == selectedWindowID ? "checkmark" : "macwindow",
                            isOn: window.id == selectedWindowID, isDisabled: false
                        ) {
                            onWindow(window.id)
                            onClose()
                        }
                        .padding(.leading, VoiceDesign.sheetNestedInset)
                    }
                }
            }
        }
        .jarvisMotion(.base, value: windowsExpanded)
        .padding(.horizontal, VoiceDesign.sheetSideInset)
        .padding(.top, VoiceDesign.sheetPaddingTop)
        .padding(.bottom, VoiceDesign.sheetPaddingBottom)
        .jarvisGlassSurface(cornerRadius: VoiceDesign.sheetRadius, isFloating: true)
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isModal)
        .accessibilityAction(.escape, onClose)
        .gesture(
            DragGesture(minimumDistance: VoiceDesign.sheetDismissDistance)
                .onEnded { value in
                    if value.translation.height > VoiceDesign.sheetDismissDistance { onClose() }
                }
        )
    }

    private func rowButton(
        title: String, systemImage: String, isOn: Bool, isDisabled: Bool, action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: VoiceDesign.sheetRowGap) {
                JarvisIcon(systemName: systemImage)
                    .foregroundStyle(isOn ? design.palette.accentInk : design.palette.inkMuted)
                    .frame(width: VoiceDesign.sheetRowIconWidth)
                Text(title)
                Spacer(minLength: 0)
            }
            .font(JarvisFont.font(size: VoiceDesign.sheetRowFontSize))
            .foregroundStyle(design.palette.ink)
            .frame(maxWidth: .infinity, minHeight: VoiceDesign.sheetRowHeight, alignment: .leading)
        }
        .buttonStyle(JarvisPressableRowButtonStyle())
        .disabled(isDisabled)
        .opacity(isDisabled ? VoiceDesign.controlDisabledOpacity : 1)
    }
}

struct VoiceWindowRow: Identifiable {
    let id: String
    let title: String
}

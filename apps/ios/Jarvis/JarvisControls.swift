import JarvisCore
import SwiftUI
import UIKit

enum JarvisControlMetrics {
    /// The hit target of an icon or menu button (44 pt); the visible button is `iconButtonVisible` (32 pt).
    static let iconButtonDiameter: CGFloat = 44
    static let iconButtonVisible = CGFloat(JarvisDesignTokens.Size.control)
    static let controlHeight = CGFloat(JarvisDesignTokens.Size.control)
    static let controlSmallHeight = CGFloat(JarvisDesignTokens.Size.controlSmall)
    static let hairline: CGFloat = 1
    static var fallbackGlassTint: Color { JarvisDesignPalette.current.fillControl }
    static var controlInk: Color { JarvisDesignPalette.current.inkMuted }
    static let photoRemoveDiameter: CGFloat = 20
    static let photoRemoveGlyphSize: CGFloat = 10
    static let voiceOrbStrokeWidth: CGFloat = 1.5
    static let labelledHorizontalPadding = CGFloat(JarvisDesignTokens.Space.s3)
    static let labelledVerticalPadding: CGFloat = 6
    static let periodSelectorHorizontalInset: CGFloat = 10
    static let periodLensVerticalMargin: CGFloat = 6
    static let periodLensMinimumHeight = JarvisSwiftUITheme.baseline.size.touchTarget - 2 * periodLensVerticalMargin
    static let segmentedSelectionInset: CGFloat = 3
    static let segmentedSelectionOpacity: Double = 0.08
    static let selectionPressScaleX: CGFloat = 0.97
    static let selectionPressScaleY: CGFloat = 0.94
    static let selectionResponseDuration: TimeInterval = 0.28
    static let selectionBounce: Double = 0.18
    static let gateOrbSize: CGFloat = 250
}

/// The shared control layer. Screens use these instead of building their own button chrome. The finish is the
/// approved design's: flat fills with a hairline (`fill-control` and `line`), never glass.

/// Shared control geometry: a flat fill with a hairline in the control's shape. The old glass modifiers keep their
/// names so every screen compiles; they all draw this.
struct JarvisGlassBackground: ViewModifier {
    var cornerRadius: CGFloat?
    var tint: Color?
    var isCircle = false
    var isInteractive = false
    var hasAccentOutline = false
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design
    var customShape: AnyShape?

    private var shape: AnyShape {
        if let customShape { return customShape }
        if isCircle { return AnyShape(Circle()) }
        if let cornerRadius {
            let baseline = JarvisSwiftUITheme.baseline.radius.surface
            let scale = baseline > 0 ? theme.radius.surface / baseline : 1
            return AnyShape(RoundedRectangle(cornerRadius: cornerRadius * scale, style: .continuous))
        }
        return AnyShape(Capsule())
    }

    func body(content: Content) -> some View {
        let palette = design.palette
        // Rows and cards (a custom shape) are surfaces; buttons, capsules and circles are controls.
        let fill = tint ?? (customShape != nil || cornerRadius != nil ? palette.surface : palette.fillControl)
        let outline = self.shape
        content.jarvisSwipeAwareBackground {
            outline.fill(fill)
                .overlay {
                    outline.stroke(hasAccentOutline ? palette.lineStrong : palette.line,
                                 lineWidth: JarvisControlMetrics.hairline)
                }
        }
    }
}

extension View {
    /// Glass behind a floating control. Pass a radius for a rounded rectangle, or none for a capsule. A tint colours
    /// accent surfaces such as the user bubble.
    func jarvisGlassSurface(cornerRadius: CGFloat? = nil, tint: Color? = nil) -> some View {
        modifier(JarvisGlassBackground(cornerRadius: cornerRadius, tint: tint))
    }

    /// The dock under the composer: `surface-raised` letting the page through as Glass asks, a strong hairline and
    /// a soft float shadow (the design's `.jv-dock`).
    func jarvisComposerGlassSurface(isFocused: Bool = false) -> some View {
        modifier(JarvisDockSurface(isFocused: isFocused))
    }

    /// The same glass in any shape: list rows use it with their own corner pattern, so rows and buttons share one look.
    func jarvisGlassSurface<S: Shape>(in shape: S, tint: Color? = nil, hasAccentOutline: Bool = false) -> some View {
        modifier(JarvisGlassBackground(tint: tint, hasAccentOutline: hasAccentOutline, customShape: AnyShape(shape)))
    }

    /// Interactive glass in a capsule for the shared labelled buttons and tabs.
    func jarvisGlassCapsule() -> some View {
        modifier(JarvisGlassBackground(isInteractive: true))
    }

    /// Glass in a true circle for the shared icon and menu buttons.
    func jarvisGlassCircle() -> some View {
        modifier(JarvisGlassBackground(isCircle: true, isInteractive: true))
    }
}

/// The dock surface (`.jv-float.jv-dock`): the frost blur behind, surface-raised mixed with the page by Glass,
/// line-strong (accent-tinted in focus), radius card and the float shadow.
struct JarvisDockSurface: ViewModifier {
    var isFocused = false
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    func body(content: Content) -> some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.card, style: .continuous)
        content.background {
            shape.fill(.ultraThinMaterial)
                .overlay { shape.fill(palette.surfaceRaised.opacity(1 - design.glass * 0.58)) }
                .overlay {
                    shape.strokeBorder(isFocused ? palette.accent.opacity(0.4) : palette.lineStrong,
                                       lineWidth: JarvisControlMetrics.hairline)
                }
                .shadow(color: .black.opacity(colorScheme == .dark ? 0.45 : 0.12), radius: 16, y: 12)
        }
    }
}

struct JarvisPanelGrabber: View {
    let title: String
    let action: () -> Void
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        Capsule()
            .fill(design.palette.lineStrong)
            .frame(width: 36, height: 4)
            .frame(maxWidth: .infinity, minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
            .contentShape(Rectangle())
            .accessibilityElement()
            .accessibilityLabel(Text(title))
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { action() }
    }
}

struct JarvisSettingsSwitch: View {
    let title: String
    @Binding var isOn: Bool

    var body: some View {
        Toggle(title, isOn: $isOn)
            .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
    }
}

/// What the composer is doing: sets the composer light's strength and how it moves (the design's `.jv-dock`).
enum JarvisRimState {
    case idle, typing, thinking, listening

    /// The light's strength: idle drifts faintly, focus (typing, listening) is full, busy (thinking) sweeps.
    var strength: Double {
        switch self {
        case .idle: 0.38
        case .typing, .listening: 1
        case .thinking: 0.85
        }
    }
}

/// The composer light (`.jv-dock`): an accent light along the dock's bottom edge with a glow under it and a fainter
/// reflection on the top edge. At idle it drifts slowly from side to side (16 s), in focus it holds full, while
/// Jarvis works it sweeps across (2.6 s). Durations follow Appearance > Motion; Reduce Motion holds it still.
struct JarvisRim: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design
    let state: JarvisRimState
    let isAnimated: Bool

    private var isStatic: Bool { reduceMotion || !isAnimated || theme.motion.scale == 0 || state == .typing || state == .listening }

    func body(content: Content) -> some View {
        content
            .background {
                light { x in
                    GeometryReader { proxy in
                        Ellipse()
                            .fill(design.palette.accent.opacity(state.strength * 0.42))
                            .frame(width: 220, height: 24)
                            .blur(radius: 16)
                            .position(x: x * proxy.size.width, y: proxy.size.height - 3)
                    }
                }
            }
            .overlay {
                light { x in edges(x: x) }
            }
    }

    @ViewBuilder private func light<Light: View>(@ViewBuilder _ draw: @escaping (CGFloat) -> Light) -> some View {
        Group {
            if isStatic {
                draw(0.5)
            } else {
                TimelineView(.animation(minimumInterval: 1.0 / 30)) { timeline in
                    draw(position(at: timeline.date))
                }
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    /// Where the light is, as a fraction of the width.
    private func position(at date: Date) -> CGFloat {
        let scale = min(2, max(0.05, theme.motion.scale))
        let t = date.timeIntervalSinceReferenceDate
        if state == .thinking {
            let lap = 2.6 / scale
            return CGFloat(-0.12 + 1.24 * t.truncatingRemainder(dividingBy: lap) / lap)
        }
        let period = 16 / scale
        let phase = t.truncatingRemainder(dividingBy: period * 2) / period
        let travel = phase < 1 ? phase : 2 - phase
        return CGFloat(0.14 + 0.72 * (0.5 - 0.5 * cos(Double.pi * travel)))
    }

    private func edges(x: CGFloat) -> some View {
        GeometryReader { proxy in
            let size = proxy.size
            let accent = design.palette.accent
            let strength = state.strength
            let shape = RoundedRectangle(cornerRadius: theme.radius.card, style: .continuous)
            ZStack {
                EllipticalGradient(colors: [accent.opacity(strength * 0.26), accent.opacity(0)],
                                   center: .center, startRadiusFraction: 0, endRadiusFraction: 0.5)
                    .frame(width: 364, height: 90)
                    .position(x: x * size.width, y: size.height * 1.18)
                    .clipShape(shape)
                ZStack {
                    EllipticalGradient(colors: [accent.opacity(strength), accent.opacity(0)],
                                       center: .center, startRadiusFraction: 0, endRadiusFraction: 0.5)
                        .frame(width: 315, height: 90)
                        .position(x: x * size.width, y: size.height)
                    EllipticalGradient(colors: [accent.opacity(strength * 0.45), accent.opacity(0)],
                                       center: .center, startRadiusFraction: 0, endRadiusFraction: 0.5)
                        .frame(width: 195, height: 60)
                        .position(x: (1 - x) * size.width, y: 0)
                }
                .mask(shape.strokeBorder(lineWidth: JarvisControlMetrics.hairline))
            }
        }
    }
}

/// Confine the moving accent to the glyphs, so their layout and hit target stay stable.
struct JarvisShimmer: ViewModifier {
    let isActive: Bool
    let duration: TimeInterval
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisTheme) private var theme

    func body(content: Content) -> some View {
        if isActive, let duration = theme.motion.duration(duration, reduceMotion: reduceMotion) {
            TimelineView(.animation(minimumInterval: 1.0 / 30)) { frame in
                let fraction = frame.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: duration) / duration
                let x = CGFloat(fraction) * 2 - 0.5
                content.foregroundStyle(LinearGradient(
                    colors: [.primary.opacity(0.78), JarvisPalette.shared.primaryColor, .primary,
                             JarvisPalette.shared.primaryColor, .primary.opacity(0.78)],
                    startPoint: UnitPoint(x: x - 0.38, y: 0.35),
                    endPoint: UnitPoint(x: x + 0.38, y: 0.65)
                ))
            }
        } else {
            content
        }
    }
}

extension View {
    func jarvisShimmer(isActive: Bool, duration: TimeInterval = 3.2) -> some View {
        modifier(JarvisShimmer(isActive: isActive, duration: duration))
    }
}

extension View {
    /// `isAnimated` is false for fixture and UI-test runs: endless animation keeps XCUITest from ever seeing the app idle.
    func jarvisRim(state: JarvisRimState, isAnimated: Bool = true) -> some View {
        modifier(JarvisRim(state: state, isAnimated: isAnimated))
    }
}

/// The one icon button, identical to the Chat header buttons: Apple glass, 44 pt target, secondary accent icon.
/// Optional busy state, count badge, selected state, tint, short text glyph and compact photo-removal chrome.
/// HIG: Buttons, Toolbars, Materials. API: ButtonStyle.glass, ButtonBorderShape.circle.
struct JarvisIconButton: View {
    @Environment(\.jarvisTheme) private var theme
    let title: String
    var systemImage: String?
    var identifier: String
    var text: String?
    var badge = 0
    var isBusy = false
    var isDisabled = false
    var isSelected = false
    var tint: Color?
    var hint = ""
    var isCompact = false
    var showsBackground = true
    /// The accent-filled variant (`.jv-icon-btn--primary`), for the one main action such as Send.
    var isPrimary = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            if isCompact {
                JarvisIcon(systemName: systemImage ?? JarvisIconName.xmark.rawValue)
                    .font(JarvisFont.font(size: JarvisControlMetrics.photoRemoveGlyphSize, weight: .medium))
                    .foregroundStyle(tint ?? JarvisControlMetrics.controlInk)
                    .opacity(isDisabled ? 0.4 : 1)
                    .frame(width: JarvisControlMetrics.photoRemoveDiameter, height: JarvisControlMetrics.photoRemoveDiameter)
                    .jarvisGlassCircle()
                    .padding(theme.spacing.xxSmall)
                    .frame(
                        width: JarvisSwiftUITheme.baseline.size.touchTarget,
                        height: JarvisSwiftUITheme.baseline.size.touchTarget,
                        alignment: .topTrailing
                    )
                    .contentShape(Rectangle())
            } else {
                glyph
            }
        }
        .jarvisControlChrome(showsBackground: showsBackground && !isCompact)
        .disabled(isDisabled || isBusy)
        .accessibilityLabel(title)
        .accessibilityHint(hint)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityIdentifier(identifier)
    }

    private var glyph: some View {
        JarvisControlGlyph(
            systemImage: systemImage, text: text, badge: badge, isBusy: isBusy,
            isDisabled: isDisabled, isSelected: isSelected, tint: tint, showsBackground: showsBackground,
            isPrimary: isPrimary
        )
    }
}

/// The checkbox mark (`.jv-check`): 16 pt, radius 4, a strong inset ring; checked is the accent with an
/// on-accent tick. `tint` replaces the accent (a calendar's colour).
struct JarvisCheckMark: View {
    let isChecked: Bool
    var tint: Color?
    var size: CGFloat = 16
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: 4, style: .continuous)
        ZStack {
            if isChecked {
                shape.fill(tint ?? palette.accent)
                Image(systemName: "checkmark")
                    .font(JarvisFont.font(size: size * 0.62, weight: .semibold))
                    .foregroundStyle(palette.onAccent)
            } else {
                shape.strokeBorder(tint ?? palette.lineStrong, lineWidth: 1.5)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// The task checkbox starts the write immediately and prevents repeated taps while it is pending.
/// The owning screen confirms success only after the write returns.
struct JarvisCheckButton: View {
    let title: String
    var identifier: String
    var isWorking = false
    var isChecked = false
    var tint: Color?
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            JarvisCheckMark(isChecked: isChecked, tint: tint)
                .opacity(isWorking ? 0.5 : 1)
                .frame(width: JarvisSwiftUITheme.baseline.size.touchTarget, height: JarvisSwiftUITheme.baseline.size.touchTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isWorking || isChecked)
        .accessibilityLabel(title)
        .accessibilityIdentifier(identifier)
    }
}

/// The one menu button: a glass icon, the same as `JarvisIconButton`, that opens a menu.
struct JarvisMenuButton<Content: View>: View {
    let title: String
    let systemImage: String
    var identifier: String
    var text: String?
    var isDisabled = false
    var tint: Color?
    var hint = ""
    var value = ""
    var showsBackground: Bool
    let content: Content

    init(
        title: String,
        systemImage: String,
        identifier: String,
        text: String? = nil,
        isDisabled: Bool = false,
        tint: Color? = nil,
        hint: String = "",
        value: String = "",
        showsBackground: Bool = true,
        @ViewBuilder content: () -> Content
    ) {
        self.title = title
        self.systemImage = systemImage
        self.identifier = identifier
        self.text = text
        self.isDisabled = isDisabled
        self.tint = tint
        self.hint = hint
        self.value = value
        self.showsBackground = showsBackground
        self.content = content()
    }

    var body: some View {
        Menu {
            content
        } label: {
            JarvisControlGlyph(
                systemImage: text == nil ? systemImage : nil, text: text, badge: 0, isBusy: false,
                isDisabled: isDisabled, isSelected: false, tint: tint, showsBackground: showsBackground
            )
        }
        .jarvisControlChrome(showsBackground: showsBackground)
        .disabled(isDisabled)
        .accessibilityLabel(title)
        .accessibilityValue(value)
        .accessibilityHint(hint)
        .accessibilityIdentifier(identifier)
    }
}

/// How a labelled button looks: the design's `jv-btn` variants.
enum JarvisButtonRole {
    /// Fill-control with a hairline and ink text.
    case standard
    /// The accent fill with on-accent text: the one main action in a view.
    case primary
    /// No fill or border, muted text.
    case ghost
    /// Standard with critical text.
    case danger
}

/// The text of a labelled control: optional leading icon or progress view, title, optional subtitle and chevron.
private struct JarvisLabelledContent: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    let title: String
    var subtitle: String?
    var systemImage: String?
    var leading: AnyView?
    var trailingSystemImage: String?
    var isBusy = false
    var isDisabled = false
    var isFullWidth = false
    var isLeading = false
    var role: JarvisButtonRole = .standard
    var isSelected = false
    var isCompact = false

    private var ink: Color {
        let palette = design.palette
        switch role {
        case .primary: return palette.onAccent
        case .ghost: return isSelected ? palette.ink : palette.inkMuted
        case .danger: return palette.critical
        case .standard: return palette.ink
        }
    }

    var body: some View {
        let height = isCompact ? JarvisControlMetrics.controlSmallHeight : JarvisControlMetrics.controlHeight
        let shape = RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
        HStack(spacing: 6) {
            if isBusy {
                JarvisLoadingView(size: .inline).accessibilityHidden(true)
            } else if let leading {
                leading
            } else if let systemImage {
                Image(systemName: systemImage)
                    .font(JarvisFont.font(size: isCompact ? 12 : 14, weight: .medium))
                    .accessibilityHidden(true)
            }
            if let subtitle {
                VStack(alignment: .leading, spacing: 0) {
                    Text(title).jarvisType(.subheading).lineLimit(1)
                    Text(subtitle).jarvisType(.caption).foregroundStyle(design.palette.inkFaint).lineLimit(1)
                }
                .padding(.vertical, 6)
            } else {
                Text(title)
                    .font(JarvisFont.font(size: isCompact ? 12 : 13, weight: isSelected ? .semibold : .medium))
                    .lineLimit(1)
            }
            if isLeading { Spacer(minLength: 0) }
            if let trailingSystemImage {
                Image(systemName: trailingSystemImage)
                    .font(JarvisFont.font(size: 11, weight: .semibold))
                    .foregroundStyle(design.palette.inkFaint)
                    .accessibilityHidden(true)
            }
        }
        .foregroundStyle(ink)
        .padding(.horizontal, isCompact ? CGFloat(JarvisDesignTokens.Space.s2) : JarvisControlMetrics.labelledHorizontalPadding)
        .frame(maxWidth: isFullWidth ? .infinity : nil, minHeight: height,
               alignment: isLeading ? .leading : .center)
        .background { background(shape) }
        .opacity(isDisabled ? 0.45 : 1)
        .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
        .contentShape(Rectangle())
    }

    @ViewBuilder private func background(_ shape: RoundedRectangle) -> some View {
        let palette = design.palette
        switch role {
        case .primary:
            shape.fill(LinearGradient(colors: [palette.accent.mix(with: .white, by: design.gradient * 0.14), palette.accent],
                                      startPoint: .top, endPoint: .bottom))
        case .ghost:
            shape.fill(isSelected ? palette.fillSelected : Color.clear)
        case .standard, .danger:
            shape.fill(isSelected ? palette.fillSelected : palette.fillControl)
                .overlay { shape.strokeBorder(palette.line, lineWidth: JarvisControlMetrics.hairline) }
        }
    }
}

/// The one labelled button: the design's `jv-btn`. `role` picks standard, primary (the accent fill), ghost or
/// danger; `isEmphasised` is the older name for primary. `subtitle` adds a second line and `isLeading` left-aligns a
/// full-width button, for quick-action rows. The visible button is 32 pt (26 compact); the touch target is 44 pt.
struct JarvisLabelledButton: View {
    let title: String
    var subtitle: String?
    var systemImage: String?
    var leading: AnyView?
    var trailingSystemImage: String?
    var identifier: String?
    var isBusy = false
    var isDisabled = false
    var isFullWidth = false
    var isLeading = false
    var isEmphasised = false
    var isSelected = false
    var usesSelectionFeedback = false
    var isDestructive = false
    var isCompact = false
    var hint = ""
    var accessibilityTitle: String?
    var accessibilityValue = ""
    var role: JarvisButtonRole = .standard
    let action: () -> Void

    private var resolvedRole: JarvisButtonRole {
        if isDestructive { return .danger }
        if isEmphasised { return .primary }
        return role
    }

    var body: some View {
        Button(action: action) {
            JarvisLabelledContent(
                title: title, subtitle: subtitle, systemImage: systemImage, leading: leading,
                trailingSystemImage: trailingSystemImage, isBusy: isBusy, isDisabled: isDisabled,
                isFullWidth: isFullWidth, isLeading: isLeading, role: resolvedRole, isSelected: isSelected,
                isCompact: isCompact
            )
        }
        .buttonStyle(JarvisSelectionPressStyle(isEnabled: usesSelectionFeedback))
        .disabled(isDisabled || isBusy)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityLabel(accessibilityTitle ?? subtitle.map { "\(title). \($0)" } ?? title)
        .accessibilityValue(accessibilityValue)
        .accessibilityHint(hint)
        .accessibilityIdentifier(identifier ?? "")
    }
}

/// A shared navigation row with a full accessible touch target.
struct JarvisRowButton<Content: View>: View {
    let identifier: String
    let action: () -> Void
    @ViewBuilder let content: () -> Content

    var body: some View {
        Button(action: action) {
            content()
                .frame(maxWidth: .infinity, minHeight: JarvisSwiftUITheme.baseline.size.touchTarget, alignment: .leading)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(identifier)
    }
}

/// Tapping an editable row still opens its editor. Its swipe actions use the shared reveal.
struct JarvisEditableRow<Content: View>: View {
    let identifier: String
    let editTitle: String
    let deleteTitle: String
    var isBusy = false
    let onEdit: () -> Void
    let onDelete: () -> Void
    @ViewBuilder let content: () -> Content

    var body: some View {
        JarvisRowButton(identifier: identifier, action: onEdit, content: content)
            .disabled(isBusy)
            .jarvisSwipeRow(trailing: [
                .init(id: identifier + ".edit", title: editTitle, systemImage: "pencil", perform: onEdit),
                .init(id: identifier + ".delete", title: deleteTitle, systemImage: "trash", isDestructive: true, perform: onDelete),
            ], isEnabled: !isBusy)
    }
}

/// A horizontally browsable action tile. Surface and geometry belong to the control layer.
struct JarvisContentTileButton<Content: View>: View {
    @Environment(\.jarvisTheme) private var theme
    let identifier: String
    let width: CGFloat
    let action: () -> Void
    @ViewBuilder let content: () -> Content

    var body: some View {
        Button(action: action) {
            content()
                .frame(width: width, alignment: .leading)
                .padding(theme.spacing.large)
                .jarvisGlassSurface(cornerRadius: JarvisSwiftUITheme.baseline.radius.card)
                .foregroundStyle(JarvisTextTone.primary.style)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(identifier)
    }
}

/// A quick-action tile: a round accent icon chip, a title and a subtitle on one glass surface. Tiles side by side
/// share the row equally.
struct JarvisTileButton: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design
    let title: String
    var subtitle: String?
    let systemImage: String
    var identifier: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: systemImage)
                    .font(JarvisFont.font(size: 16, weight: .medium))
                    .foregroundStyle(design.palette.accentInk)
                    .frame(width: 32, height: 32)
                    .background(design.palette.accentSoft,
                                in: RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous))
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .jarvisType(.heading)
                        .foregroundStyle(design.palette.ink)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                        .fixedSize(horizontal: false, vertical: true)
                    if let subtitle {
                        Text(subtitle)
                            .jarvisType(.caption)
                            .foregroundStyle(design.palette.inkFaint)
                            .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(.vertical, theme.spacing.small)
            .padding(.leading, theme.spacing.listRowVertical)
            .padding(.trailing, theme.spacing.medium)
            .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
            .contentShape(RoundedRectangle(cornerRadius: theme.radius.card, style: .continuous))
        }
        .buttonStyle(.plain)
        .jarvisGlassSurface(cornerRadius: JarvisSwiftUITheme.baseline.radius.card)
        .accessibilityLabel(subtitle.map { "\(title). \($0)" } ?? title)
        .accessibilityIdentifier(identifier)
    }
}

/// One entry of a `JarvisTabStrip`.
struct JarvisTabItem<Tag: Hashable> {
    let tag: Tag
    let title: String
    var identifier: String?
}

/// One interruptible press response for every tab, range and segmented choice.
/// Button activation remains immediate; Reduce Motion keeps a static pressed highlight.
private struct JarvisSelectionPressStyle: ButtonStyle {
    var isEnabled = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisTheme) private var theme

    func makeBody(configuration: Configuration) -> some View {
        let duration = isEnabled
            ? theme.motion.duration(JarvisControlMetrics.selectionResponseDuration, reduceMotion: reduceMotion)
            : nil
        let animation: Animation? = isEnabled ? .spring(duration: JarvisControlMetrics.selectionResponseDuration,
                                                        bounce: JarvisControlMetrics.selectionBounce) : nil
        configuration.label
            .scaleEffect(
                x: isEnabled && configuration.isPressed && duration != nil ? JarvisControlMetrics.selectionPressScaleX : 1,
                y: isEnabled && configuration.isPressed && duration != nil ? JarvisControlMetrics.selectionPressScaleY : 1
            )
            .brightness(isEnabled && configuration.isPressed ? 0.03 : 0)
            .jarvisAnimation(animation, value: configuration.isPressed)
    }
}

/// The selected segment of a joined control (`.jv-seg`): surface-raised with a hairline ring, moving between
/// segments. Separate scrolling choices are chips (`.jv-chip`): a hairline, accent-soft when selected.
private struct JarvisSelectionLens: ViewModifier {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    let namespace: Namespace.ID
    let isSelected: Bool
    let isSeparate: Bool

    func body(content: Content) -> some View {
        let palette = design.palette
        if isSeparate {
            let shape = RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
            content.background {
                shape.fill(isSelected ? palette.accentSoft : Color.clear)
                    .overlay { shape.strokeBorder(isSelected ? Color.clear : palette.line, lineWidth: JarvisControlMetrics.hairline) }
            }
        } else if isSelected {
            let shape = RoundedRectangle(cornerRadius: max(0, theme.radius.control - 2), style: .continuous)
            content.background {
                shape.fill(palette.surfaceRaised)
                    .overlay { shape.strokeBorder(palette.line, lineWidth: JarvisControlMetrics.hairline) }
                    .shadow(color: palette.shadowCard, radius: 1, y: 1)
                    .matchedGeometryEffect(id: "selected", in: namespace)
            }
        } else {
            content
        }
    }
}

/// Shared anatomy and motion for equal-width segments, compact ranges and scrolling choices: the design's
/// segmented control (12 pt medium, 20 pt segments inside a 2 pt field) and chips. Each segment keeps a 44 pt
/// touch target around the drawn control.
private struct JarvisSelectionRow<Tag: Hashable>: View {
    enum Layout { case segments, period, scrolling }
    @Namespace private var namespace
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    let title: String
    let identifierPrefix: String
    let items: [JarvisTabItem<Tag>]
    @Binding var selection: Tag
    let layout: Layout

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
        Group {
            if layout == .scrolling {
                choices
            } else {
                choices
                    .padding(2)
                    .background {
                        shape.fill(palette.fillField)
                            .overlay { shape.strokeBorder(palette.line, lineWidth: JarvisControlMetrics.hairline) }
                    }
                    .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
                    .contentShape(Rectangle())
            }
        }
        .jarvisMotion(.base, value: selection)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(title)
    }

    private static func hitSlop(_ layout: Layout) -> CGFloat {
        layout == .scrolling ? 0
            : max(0, (JarvisSwiftUITheme.baseline.size.touchTarget - (JarvisControlMetrics.controlSmallHeight - 6)) / 2)
    }

    private var choices: some View {
        let palette = design.palette
        return HStack(spacing: layout == .scrolling ? 6 : 1) {
            ForEach(Array(items.enumerated()), id: \.element.tag) { index, item in
                let isSelected = selection == item.tag
                Button { selection = item.tag } label: {
                    Text(item.title)
                        .font(JarvisFont.font(size: layout == .scrolling ? 13 : 12, weight: .medium))
                        .foregroundStyle(isSelected ? palette.ink : palette.inkMuted)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                        .padding(.horizontal, CGFloat(JarvisDesignTokens.Space.s2))
                        .frame(
                            minWidth: 28,
                            maxWidth: layout == .segments ? .infinity : nil,
                            minHeight: layout == .scrolling ? 28 : JarvisControlMetrics.controlSmallHeight - 6
                        )
                        .modifier(JarvisSelectionLens(namespace: namespace, isSelected: isSelected,
                                                      isSeparate: layout == .scrolling))
                        .frame(minHeight: layout == .scrolling ? JarvisSwiftUITheme.baseline.size.touchTarget : nil)
                        // Drawn compact inside the row, but each segment still takes taps across the row's 44 pt.
                        .padding(.vertical, Self.hitSlop(layout))
                        .contentShape(Rectangle())
                        .padding(.vertical, -Self.hitSlop(layout))
                }
                .buttonStyle(JarvisSelectionPressStyle())
                .accessibilityAddTraits(isSelected ? .isSelected : [])
                .accessibilityIdentifier(item.identifier ?? "\(identifierPrefix).\(index)")
            }
        }
    }
}

/// Scrolling alternatives use the same glass lens and press behavior as equal-width segments.
struct JarvisTabStrip<Tag: Hashable>: View {
    @Environment(\.jarvisTheme) private var theme
    let title: String
    let identifierPrefix: String
    let items: [JarvisTabItem<Tag>]
    @Binding var selection: Tag

    var body: some View {
        ScrollView(.horizontal) {
            JarvisSelectionRow(title: title, identifierPrefix: identifierPrefix,
                               items: items, selection: $selection, layout: .scrolling)
                .padding(.vertical, theme.spacing.xxSmall)
        }
        .scrollIndicators(.hidden)
        .scrollClipDisabled()
    }
}

/// One full-width glass surface with equal-width segments and a moving native selected lens.
struct JarvisSegmentedBar<Tag: Hashable>: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let title: String
    let identifierPrefix: String
    let items: [JarvisTabItem<Tag>]
    @Binding var selection: Tag

    @ViewBuilder
    var body: some View {
        if dynamicTypeSize.isAccessibilitySize {
            JarvisTabStrip(title: title, identifierPrefix: identifierPrefix,
                           items: items, selection: $selection)
        } else {
            ViewThatFits(in: .horizontal) {
                JarvisSelectionRow(title: title, identifierPrefix: identifierPrefix,
                                   items: items, selection: $selection, layout: .segments)
                JarvisTabStrip(title: title, identifierPrefix: identifierPrefix,
                               items: items, selection: $selection)
            }
        }
    }
}

/// The one search field for every page (the design's search bar): a field-filled, hairline-bordered row with a
/// magnifier and a clear button. The text field carries `identifier` and the clear button `identifier.clear`.
struct JarvisSearchField: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    let placeholder: String
    @Binding var text: String
    let identifier: String
    let clearTitle: String
    var accessibilityTitle: String?

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
        HStack(spacing: CGFloat(JarvisDesignTokens.Space.s2)) {
            JarvisIcon(.magnifyingGlass)
                .font(JarvisFont.font(size: 14, weight: .medium))
                .foregroundStyle(palette.inkFaint)
                .accessibilityHidden(true)
            TextField(placeholder, text: $text, prompt: Text(placeholder).foregroundStyle(palette.inkFaint))
                .font(JarvisFont.font(.body))
                .foregroundStyle(palette.ink)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.search)
                .accessibilityLabel(accessibilityTitle ?? placeholder)
                .accessibilityIdentifier(identifier)
            if !text.isEmpty {
                Button { text = "" } label: {
                    JarvisIcon(.xmarkCircleFill)
                        .font(JarvisFont.font(size: 14))
                        .foregroundStyle(palette.inkFaint)
                        .frame(width: JarvisSwiftUITheme.baseline.size.touchTarget,
                               height: JarvisSwiftUITheme.baseline.size.touchTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(clearTitle)
                .accessibilityIdentifier("\(identifier).clear")
            }
        }
        .padding(.leading, CGFloat(JarvisDesignTokens.Space.s3))
        .padding(.trailing, text.isEmpty ? CGFloat(JarvisDesignTokens.Space.s3) : 0)
        .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
        .frame(maxWidth: .infinity)
        .background {
            shape.fill(palette.fillField)
                .overlay { shape.strokeBorder(palette.line, lineWidth: JarvisControlMetrics.hairline) }
        }
    }
}

/// A compact period control inside a hero, with one glass surface and accessible 44 pt targets.
struct JarvisPeriodSelector<Tag: Hashable>: View {
    let title: String
    let identifierPrefix: String
    let items: [JarvisTabItem<Tag>]
    @Binding var selection: Tag

    var body: some View {
        ViewThatFits(in: .horizontal) {
            segments.fixedSize(horizontal: true, vertical: false)
            ScrollView(.horizontal) {
                segments.fixedSize(horizontal: true, vertical: false)
            }.scrollIndicators(.hidden)
        }
        .accessibilityIdentifier("\(identifierPrefix).scroll")
    }

    private var segments: some View {
        JarvisSelectionRow(title: title, identifierPrefix: identifierPrefix,
                           items: items, selection: $selection, layout: .period)
    }
}

/// All represents a separate lifetime read. Fixed ranges keep their normal data paths.
struct JarvisHistoryPeriodSelector<Tag: Hashable>: View {
    let title: String
    let identifierPrefix: String
    let items: [JarvisTabItem<Tag>]
    @Binding var selection: Tag
    @Binding var all: Bool

    var body: some View {
        let options = items.map { JarvisTabItem<Tag?>(tag: $0.tag, title: $0.title, identifier: $0.identifier) }
        JarvisPeriodSelector(title: title, identifierPrefix: identifierPrefix,
            items: options + [JarvisTabItem(tag: nil, title: "All", identifier: identifierPrefix + ".all")],
            selection: Binding(get: { all ? nil : selection }, set: { value in
                all = value == nil
                if let value { selection = value }
            }))
    }
}

/// A quiet text action beside a section heading, such as Log or Show all.
struct JarvisTextButton: View {
    let title: String
    var identifier = ""
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(title)
                .font(JarvisFont.font(size: 13, weight: .medium))
                .foregroundStyle(JarvisDesignPalette.current.accentInk)
                .frame(minWidth: JarvisSwiftUITheme.baseline.size.touchTarget, minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(identifier)
    }
}

/// A small non-interactive status pill: an icon and text on glass, for state the owner must always see, such as
/// the test chat engine in the Chat header. Meaning comes from the icon and the text, never from colour alone.
struct JarvisStatusPill: View {
    @Environment(\.jarvisTheme) private var theme
    let title: String
    let systemImage: String
    var accessibilityTitle: String?
    var identifier = ""

    var body: some View {
        Label(title, systemImage: systemImage)
            .font(JarvisFont.font(size: 12, weight: .medium))
            .foregroundStyle(JarvisDesignPalette.current.ink)
            .lineLimit(1)
            .padding(.horizontal, 6)
            .frame(minHeight: 22)
            .jarvisGlassSurface(cornerRadius: theme.radius.control, tint: .clear)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(accessibilityTitle ?? title)
            .accessibilityIdentifier(identifier)
    }
}

/// A labelled button that opens a menu (the period picker): the same glass, text and chevron.
struct JarvisLabelledMenu<Content: View>: View {
    let title: String
    var identifier: String?
    var isDisabled = false
    var isFullWidth = false
    var accessibilityTitle: String?
    let content: Content

    init(
        title: String,
        identifier: String? = nil,
        isDisabled: Bool = false,
        isFullWidth: Bool = false,
        accessibilityTitle: String? = nil,
        @ViewBuilder content: () -> Content
    ) {
        self.title = title
        self.identifier = identifier
        self.isDisabled = isDisabled
        self.isFullWidth = isFullWidth
        self.accessibilityTitle = accessibilityTitle
        self.content = content()
    }

    var body: some View {
        Menu {
            content
        } label: {
            JarvisLabelledContent(
                title: title, trailingSystemImage: "chevron.down", isDisabled: isDisabled,
                isFullWidth: isFullWidth, isLeading: isFullWidth
            )
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .accessibilityLabel(accessibilityTitle ?? title)
        .accessibilityIdentifier(identifier ?? "")
    }
}

/// The camera shutter: a white ring with a white disc, or a progress view while a photo is taken.
struct JarvisShutterButton: View {
    let title: String
    var identifier = "camera.shutter"
    var isBusy = false
    var isDisabled = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            if isBusy {
                JarvisLoadingView(size: .inline)
                    .frame(width: JarvisSwiftUITheme.baseline.size.touchTarget, height: JarvisSwiftUITheme.baseline.size.touchTarget)
            } else {
                Circle()
                    .stroke(.white, lineWidth: JarvisControlMetrics.voiceOrbStrokeWidth * 2)
                    .frame(width: JarvisSwiftUITheme.baseline.size.touchTarget, height: JarvisSwiftUITheme.baseline.size.touchTarget)
                    .overlay(Circle().fill(.white).jarvisPadding(.compact))
            }
        }
        .buttonStyle(.plain)
        .disabled(isBusy || isDisabled)
        .accessibilityLabel(title)
        .accessibilityIdentifier(identifier)
    }
}

/// Icon, short text or progress view in the design's 32 pt icon button (`.jv-icon-btn`) inside a 44 pt target,
/// with an optional count badge. `showsBackground` is the filled variant (fill-control and a hairline); selected is
/// `is-on` (accent-soft with accent ink).
private struct JarvisControlGlyph: View {
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design
    var systemImage: String?
    var text: String?
    let badge: Int
    let isBusy: Bool
    let isDisabled: Bool
    let isSelected: Bool
    var tint: Color?
    var showsBackground = true
    var isPrimary = false

    private var color: Color {
        let palette = design.palette
        let base = isPrimary ? palette.onAccent : tint ?? (isSelected ? palette.accentInk : palette.inkMuted)
        return base.opacity(isDisabled ? 0.45 : 1)
    }

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
        Group {
            if isBusy {
                JarvisLoadingView(size: .inline)
            } else if let text {
                Text(text)
                    .font(JarvisFont.font(size: 13, weight: .semibold))
                    .foregroundStyle(color)
            } else if let systemImage {
                Image(systemName: systemImage)
                    .symbolVariant(badge > 0 ? .fill : .none)
                    .font(JarvisFont.font(size: CGFloat(JarvisDesignTokens.Size.icon), weight: .medium))
                    .foregroundStyle(color)
            }
        }
        .frame(width: JarvisControlMetrics.iconButtonVisible, height: JarvisControlMetrics.iconButtonVisible)
        .background {
            if isPrimary {
                shape.fill(palette.accent)
            } else if isSelected {
                shape.fill(palette.accentSoft)
            } else if showsBackground {
                shape.fill(palette.fillControl)
                    .overlay { shape.strokeBorder(palette.line, lineWidth: JarvisControlMetrics.hairline) }
            }
        }
        .overlay(alignment: .topTrailing) {
            if badge > 0 {
                Text(badge > 99 ? "99+" : "\(badge)")
                    .font(JarvisFont.font(size: 10, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(palette.onAccent)
                    .padding(.horizontal, 4)
                    .frame(minWidth: 16, minHeight: 16)
                    .background(palette.accent, in: Capsule())
                    .offset(x: 5, y: -5)
                    .accessibilityHidden(true)
            }
        }
        .frame(width: JarvisControlMetrics.iconButtonDiameter, height: JarvisControlMetrics.iconButtonDiameter)
        .contentShape(Rectangle())
    }
}

private extension View {
    /// Icon and menu buttons draw their own 32 pt chrome inside a 44 pt target. In a toolbar the item must also hide
    /// the system container (`sharedBackgroundVisibility(.hidden)`).
    func jarvisControlChrome(showsBackground: Bool = true) -> some View {
        buttonStyle(.plain)
    }
}

/// Check mark that confirms a sheet. Shows a progress view while the work runs.
struct JarvisSheetConfirmButton: View {
    let title: String
    var isWorking = false
    var isDisabled = false
    let action: () -> Void

    var body: some View {
        JarvisIconButton(
            title: title,
            systemImage: "checkmark",
            identifier: "sheet.confirm",
            isBusy: isWorking,
            isDisabled: isDisabled,
            action: action
        )
    }
}

/// X that closes a sheet. It sits on the right, within thumb reach.
struct JarvisSheetCloseButton: View {
    let title: String
    var isDisabled = false
    let action: () -> Void

    var body: some View {
        JarvisIconButton(
            title: title,
            systemImage: "xmark",
            identifier: "sheet.cancel",
            isDisabled: isDisabled,
            action: action
        )
    }
}

/// Toolbar content for sheet confirmation.
struct JarvisSheetToolbar: ToolbarContent {
    let confirmTitle: String
    let closeTitle: String
    var isWorking = false
    var isConfirmDisabled = false
    let onConfirm: () -> Void
    let onClose: () -> Void

    var body: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            JarvisSheetConfirmButton(
                title: confirmTitle,
                isWorking: isWorking,
                isDisabled: isConfirmDisabled,
                action: onConfirm
            )
        }
        .sharedBackgroundVisibility(.hidden)
    }
}

/// The one orb: the cognitive lattice, always square (fixed aspect ratio and a circular clip) and scaled by size
/// only, so it looks the same on Home, the Gate, Voice, the Watch and in a Live Activity at every size. The drawing
/// lives in JarvisCore (`JarvisLatticeOrbView`) so every target shares it. Never draw an orb elsewhere.
/// `isPaused` holds the current frame while the orb is covered.
/// API: View.aspectRatio(_:contentMode:), View.clipShape(_:), Circle.
struct JarvisOrb: View {
    let activity: JarvisOrbActivity
    var size: CGFloat = JarvisControlMetrics.gateOrbSize
    var isStatic = false
    var isPaused = false
    var adaptsToLowPower = false
    var palette: JarvisPaletteSelection? = nil
    var snapshot: JarvisOrbFrame? = nil

    var body: some View {
        JarvisLatticeOrbView(
            activity: activity, isStatic: isStatic, isPaused: isPaused,
            adaptsToLowPower: adaptsToLowPower, palette: palette, snapshot: snapshot
        )
            .aspectRatio(1, contentMode: .fit)
            .frame(width: size, height: size)
            .clipShape(Circle())
            .accessibilityHidden(true)
    }
}

/// The orb as a button (Home composer voice entry): the shared orb in a 44 pt target, no extra chrome.
struct JarvisOrbButton: View {
    let title: String
    var identifier: String
    var activity: JarvisOrbActivity = .calm
    var size: CGFloat = 28
    var isStatic = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            JarvisOrb(activity: activity, size: size, isStatic: isStatic)
                .frame(
                    width: JarvisSwiftUITheme.baseline.size.touchTarget,
                    height: JarvisSwiftUITheme.baseline.size.touchTarget
                )
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
        .accessibilityIdentifier(identifier)
    }
}

extension JarvisOrbActivity {
    /// The orb's activity for a live Voice session.
    init(voiceState: VoiceSessionState, isMuted: Bool) {
        if isMuted {
            self = .muted
            return
        }
        switch voiceState {
        case .listening: self = .listening
        case .thinking: self = .thinking
        case .speaking: self = .speaking
        case .reconnecting: self = .reconnecting
        case .failed, .ended: self = .offline
        case .idle, .connecting: self = .calm
        }
    }
}

/// Orange icon for the composer row (voice, dictation, send, stop): primary accent, no background, 44 pt target.
/// While `isBusy` it shows a progress view instead of the icon.
struct JarvisComposerIconButton: View {
    let title: String
    let systemImage: String
    var identifier: String
    var hint = ""
    var isDisabled = false
    var isBusy = false
    var iconSize = JarvisSwiftUITheme.baseline.size.icon
    /// The send button: the accent-filled icon button. Others are muted ink with no fill.
    var isPrimary = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            JarvisComposerGlyph(systemImage: systemImage, isBusy: isBusy, iconSize: iconSize, isPrimary: isPrimary)
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .accessibilityLabel(title)
        .accessibilityHint(hint)
        .accessibilityIdentifier(identifier)
    }
}

/// The composer's plus: the same accent and icon treatment, opening a menu.
struct JarvisComposerMenuButton<Content: View>: View {
    let title: String
    let systemImage: String
    var identifier: String
    var hint = ""
    var isDisabled = false
    let content: Content

    init(
        title: String,
        systemImage: String,
        identifier: String,
        hint: String = "",
        isDisabled: Bool = false,
        @ViewBuilder content: () -> Content
    ) {
        self.title = title
        self.systemImage = systemImage
        self.identifier = identifier
        self.hint = hint
        self.isDisabled = isDisabled
        self.content = content()
    }

    var body: some View {
        Menu {
            content
        } label: {
            JarvisComposerGlyph(
                systemImage: systemImage, isBusy: false, iconSize: JarvisSwiftUITheme.baseline.size.icon
            )
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuOrder(.fixed)
        .disabled(isDisabled)
        .accessibilityLabel(title)
        .accessibilityHint(hint)
        .accessibilityIdentifier(identifier)
    }
}

private struct JarvisComposerGlyph: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    let systemImage: String
    let isBusy: Bool
    let iconSize: CGFloat
    var isPrimary = false

    var body: some View {
        Group {
            if isBusy {
                JarvisLoadingView(size: .inline)
            } else {
                Image(systemName: systemImage)
                    .font(JarvisFont.font(size: iconSize, weight: .medium))
                    .foregroundStyle(isPrimary ? design.palette.onAccent : design.palette.inkMuted)
                    .frame(width: JarvisControlMetrics.iconButtonVisible, height: JarvisControlMetrics.iconButtonVisible)
                    .background {
                        if isPrimary {
                            RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
                                .fill(design.palette.accent)
                        }
                    }
            }
        }
        .frame(
            width: JarvisSwiftUITheme.baseline.size.touchTarget,
            height: JarvisSwiftUITheme.baseline.size.touchTarget
        )
        .contentShape(Rectangle())
    }
}

/// Live audio line for dictation: a centred line whose peaks follow the microphone level, newest on the right.
/// One Canvas, no per-frame work beyond the level updates it is given.
struct JarvisWaveform: View {
    let levels: [Float]

    var body: some View {
        Canvas { context, size in
            guard !levels.isEmpty else { return }
            let step = size.width / CGFloat(levels.count)
            var path = Path()
            for (index, level) in levels.enumerated() {
                let x = (CGFloat(index) + 0.5) * step
                let half = max(1, CGFloat(level) * size.height / 2)
                path.move(to: CGPoint(x: x, y: size.height / 2 - half))
                path.addLine(to: CGPoint(x: x, y: size.height / 2 + half))
            }
            context.stroke(
                path,
                with: .color(JarvisPalette.shared.primaryColor),
                style: StrokeStyle(lineWidth: max(1.5, step * 0.5), lineCap: .round)
            )
        }
        .frame(height: JarvisSwiftUITheme.baseline.size.touchTarget)
        .jarvisAnimation(.linear(duration: 0.05), value: levels)
        .accessibilityHidden(true)
    }
}

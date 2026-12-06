import JarvisCore
import SwiftUI

private enum JarvisControlMetrics {
    static let controlInk = Color.primary.opacity(0.82)
    static let photoRemoveDiameter: CGFloat = 20
    static let photoRemoveGlyphSize: CGFloat = 10
    /// How far the composer rim's pulse travels outwards before it fades.
    static let rimRippleReach: CGFloat = 7
    static let voiceOrbStrokeWidth: CGFloat = 1.5
    static let labelledHorizontalPadding: CGFloat = 16
    static let labelledVerticalPadding: CGFloat = 10
    static let periodSelectorHorizontalInset: CGFloat = 10
    static let periodLensVerticalMargin: CGFloat = 6
    static let periodLensMinimumHeight = JarvisDesignTokens.controlMinimumHeight - 2 * periodLensVerticalMargin
    static let segmentedSelectionInset: CGFloat = 3
    static let segmentedSelectionOpacity: Double = 0.08
    static let selectionPressScaleX: CGFloat = 0.97
    static let selectionPressScaleY: CGFloat = 0.94
    static let selectionResponseDuration: TimeInterval = 0.28
    static let selectionBounce: Double = 0.18
    static let gateOrbSize: CGFloat = 250
}

enum JarvisSpacingRole {
    case xxSmall, xSmall, compact, small, medium, large, xLarge, xxLarge, xxxLarge, listRowVertical

    func resolve(_ spacing: JarvisSwiftUITheme.Spacing) -> CGFloat {
        switch self {
        case .xxSmall: spacing.xxSmall
        case .xSmall: spacing.xSmall
        case .compact: spacing.compact
        case .small: spacing.small
        case .medium: spacing.medium
        case .large: spacing.large
        case .xLarge: spacing.xLarge
        case .xxLarge: spacing.xxLarge
        case .xxxLarge: spacing.xxxLarge
        case .listRowVertical: spacing.listRowVertical
        }
    }
}

struct JarvisThemeVStack<Content: View>: View {
    @Environment(\.jarvisTheme) private var theme
    let alignment: HorizontalAlignment
    let spacing: JarvisSpacingRole?
    let content: Content

    init(alignment: HorizontalAlignment = .center, spacing: JarvisSpacingRole? = nil,
         @ViewBuilder content: () -> Content) {
        self.alignment = alignment
        self.spacing = spacing
        self.content = content()
    }

    var body: some View {
        VStack(alignment: alignment, spacing: spacing.map { $0.resolve(theme.spacing) }) { content }
    }
}

struct JarvisThemeHStack<Content: View>: View {
    @Environment(\.jarvisTheme) private var theme
    let alignment: VerticalAlignment
    let spacing: JarvisSpacingRole?
    let content: Content

    init(alignment: VerticalAlignment = .center, spacing: JarvisSpacingRole? = nil,
         @ViewBuilder content: () -> Content) {
        self.alignment = alignment
        self.spacing = spacing
        self.content = content()
    }

    var body: some View {
        HStack(alignment: alignment, spacing: spacing.map { $0.resolve(theme.spacing) }) { content }
    }
}

private struct JarvisThemePadding: ViewModifier {
    @Environment(\.jarvisTheme) private var theme
    let edges: Edge.Set
    let role: JarvisSpacingRole

    func body(content: Content) -> some View {
        content.padding(edges, role.resolve(theme.spacing))
    }
}

extension View {
    func jarvisPadding(_ role: JarvisSpacingRole) -> some View {
        modifier(JarvisThemePadding(edges: .all, role: role))
    }

    func jarvisPadding(_ edges: Edge.Set, _ role: JarvisSpacingRole) -> some View {
        modifier(JarvisThemePadding(edges: edges, role: role))
    }
}

/// The shared control layer. Screens use these instead of building their own button chrome:
/// icon-only, SF Symbols, 44 pt hit targets and the system glass or prominent styles.
/// HIG: Buttons, Toolbars, Sheets, Toggles, Pickers. API: ButtonStyle.glass, ToolbarContent, Label, LabelStyle.iconOnly.

/// Shared control geometry and role colour. The material renderer owns the finish.
struct JarvisGlassBackground: ViewModifier {
    var cornerRadius: CGFloat?
    var tint: Color?
    var isCircle = false
    var isInteractive = false
    @Environment(\.jarvisCardRole) private var cardRole
    @Environment(\.jarvisTheme) private var theme
    var customShape: AnyShape?
    private var surfaceTint: Color? {
        if let tint { return tint }
        if customShape != nil {
            return JarvisSurfacePalette.shared.color(cardRole, inherit: "card")?.opacity(0.3) ?? JarvisDesignTokens.glassFill
        }
        return nil
    }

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
        let tint = surfaceTint ?? JarvisSurfacePalette.shared.color("control")?.opacity(0.3) ?? JarvisDesignTokens.glassFill
        content.jarvisSwipeAwareBackground {
            JarvisMaterialSurface(in: shape, style: .control, tint: tint,
                                  solid: JarvisDesignTokens.glassSolid, interactive: isInteractive)
        }
    }
}

extension View {
    /// Glass behind a floating control. Pass a radius for a rounded rectangle, or none for a capsule. A tint colours
    /// accent surfaces such as the user bubble.
    func jarvisGlassSurface(cornerRadius: CGFloat? = nil, tint: Color? = nil) -> some View {
        modifier(JarvisGlassBackground(cornerRadius: cornerRadius, tint: tint))
    }

    /// The same glass in any shape: list rows use it with their own corner pattern, so rows and buttons share one look.
    func jarvisGlassSurface<S: Shape>(in shape: S, tint: Color? = nil) -> some View {
        modifier(JarvisGlassBackground(tint: tint, customShape: AnyShape(shape)))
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

struct JarvisPanelGrabber: View {
    let title: String
    let action: () -> Void

    var body: some View {
        Capsule()
            .fill(.secondary)
            .frame(width: 36, height: 5)
            .frame(maxWidth: .infinity, minHeight: JarvisDesignTokens.controlMinimumHeight)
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
            .frame(minHeight: JarvisDesignTokens.controlMinimumHeight)
    }
}

/// What the composer is doing, as the board's `data-cs` states: sets the rim's strength, speed and width.
enum JarvisRimState {
    case idle, typing, thinking, listening

    var opacity: Double {
        switch self {
        case .idle: 0.4
        case .typing, .listening: 0.9
        case .thinking: 1
        }
    }

    /// Seconds for one lap of the light sweep.
    var lap: Double {
        switch self {
        case .idle: 16
        case .typing: 8
        case .thinking: 4
        case .listening: 5
        }
    }

    var width: CGFloat {
        switch self {
        case .idle: 1.5
        case .typing, .listening: 2
        case .thinking: 3
        }
    }

    /// Deepest dip of the random pulse; the busy state breathes more than the idle one.
    var pulseDepth: ClosedRange<Double> {
        self == .thinking ? 0.25...0.5 : 0.1...0.25
    }
}

/// Accent rim with a slow travelling light and a randomised pulse (board: composer `.cring`).
/// Cheap by construction: one stroked shape redrawn at 12 fps, no mask, no blur, no offscreen pass.
/// Under Reduce Motion the rim is steady: no sweep and no pulse.
/// API: ShapeStyle.strokeBorder, AngularGradient, TimelineView, Animation.easeInOut.
struct JarvisRim: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisTheme) private var theme
    let cornerRadius: CGFloat
    let state: JarvisRimState
    let isAnimated: Bool
    @State private var pulse = 1.0
    @State private var clock = RimClock()

    private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: cornerRadius, style: .continuous) }
    private var isStatic: Bool { reduceMotion || !isAnimated || theme.motion.scale == 0 }

    func body(content: Content) -> some View {
        content.overlay {
            Group {
                if isStatic {
                    rim(angle: 0)
                } else {
                    TimelineView(.animation(minimumInterval: 1.0 / 15)) { timeline in
                        ZStack {
                            rim(angle: clock.advance(to: timeline.date, lap: state.lap / theme.motion.scale))
                            ripple(at: timeline.date)
                        }
                    }
                }
            }
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
        .task(id: "\(state)-\(isStatic)") { await breathe() }
    }

    private func rim(angle: Double) -> some View {
        ZStack {
            shape.strokeBorder(JarvisPalette.shared.primaryColor.opacity(0.35), lineWidth: 1)
            shape.strokeBorder(
                AngularGradient(
                    stops: [
                        .init(color: .clear, location: 0),
                        .init(color: .clear, location: 0.52),
                        .init(color: JarvisPalette.shared.primaryColor, location: 0.78),
                        .init(color: JarvisPalette.shared.primaryColor, location: 0.94),
                        .init(color: .clear, location: 1),
                    ],
                    center: .center,
                    angle: .degrees(angle)
                ),
                lineWidth: state.width
            )
        }
        .opacity(state.opacity * pulse)
    }

    /// A faint copy of the border that radiates outwards and fades, once every few seconds.
    private func ripple(at date: Date) -> some View {
        let period = state == .thinking ? 2.4 : 3.6
        let phase = date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: period) / period
        return shape
            .inset(by: -JarvisControlMetrics.rimRippleReach * phase)
            .stroke(JarvisPalette.shared.primaryColor, lineWidth: 1)
            .opacity((1 - phase) * 0.3 * state.opacity)
    }

    /// Dips the rim at random intervals and depths, so it never ticks like a metronome.
    private func breathe() async {
        pulse = 1
        guard !isStatic else { return }
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(Double.random(in: 2.5...7)))
            let duration = Double.random(in: 1.2...2.6)
            guard let scaledDuration = theme.motion.duration(duration, reduceMotion: reduceMotion) else {
                pulse = 1
                return
            }
            JarvisMotion.animate(.easeInOut(duration: duration), profileScale: theme.motion.scale,
                                 reduceMotion: reduceMotion) { pulse = 1 - Double.random(in: state.pulseDepth) }
            try? await Task.sleep(for: .seconds(scaledDuration))
            JarvisMotion.animate(.easeInOut(duration: duration), profileScale: theme.motion.scale,
                                 reduceMotion: reduceMotion) { pulse = 1 }
            try? await Task.sleep(for: .seconds(scaledDuration))
        }
    }
}

/// Keeps the sweep angle continuous when the lap time changes with the state.
final class RimClock {
    private var angle = 0.0
    private var last: Date?

    func advance(to now: Date, lap: Double) -> Double {
        if let last {
            let t = now.timeIntervalSinceReferenceDate
            // Two slow, unrelated waves make the sweep speed up and slow down without a fixed rhythm.
            let speed = 1 + 0.55 * sin(t / 2.3) + 0.25 * sin(t / 0.9 + 1)
            angle = (angle + now.timeIntervalSince(last) / lap * 360 * speed).truncatingRemainder(dividingBy: 360)
        }
        last = now
        return angle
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
    func jarvisRim(cornerRadius: CGFloat, state: JarvisRimState, isAnimated: Bool = true) -> some View {
        modifier(JarvisRim(cornerRadius: cornerRadius, state: state, isAnimated: isAnimated))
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
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            if isCompact {
                JarvisIcon(systemName: systemImage ?? JarvisIconName.xmark.rawValue)
                    .font(.system(size: JarvisControlMetrics.photoRemoveGlyphSize, weight: .regular))
                    .foregroundStyle(tint ?? JarvisControlMetrics.controlInk)
                    .opacity(isDisabled ? 0.4 : 1)
                    .frame(width: JarvisControlMetrics.photoRemoveDiameter, height: JarvisControlMetrics.photoRemoveDiameter)
                    .jarvisGlassCircle()
                    .padding(theme.spacing.xxSmall)
                    .frame(
                        width: JarvisDesignTokens.chatMinimumTapTarget,
                        height: JarvisDesignTokens.chatMinimumTapTarget,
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
            isDisabled: isDisabled, isSelected: isSelected, tint: tint
        )
    }
}

/// The task checkbox starts the write immediately and prevents repeated taps while it is pending.
/// The owning screen confirms success only after the write returns.
struct JarvisCheckButton: View {
    let title: String
    var identifier: String
    var isWorking = false
    var isChecked = false
    var tint: Color = .secondary
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            JarvisIcon(isChecked ? .checkmarkCircleFill : .circle)
                .font(.system(size: JarvisDesignTokens.iconButtonGlyphSize))
                .foregroundStyle(tint)
                .opacity(isWorking ? 0.5 : 1)
                .frame(width: JarvisDesignTokens.chatMinimumTapTarget, height: JarvisDesignTokens.chatMinimumTapTarget)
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
                isDisabled: isDisabled, isSelected: false, tint: tint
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

/// The text of a labelled control: optional leading icon or progress view, title, optional subtitle and chevron.
private struct JarvisLabelledContent: View {
    let title: String
    var subtitle: String?
    var systemImage: String?
    var leading: AnyView?
    var trailingSystemImage: String?
    var isBusy = false
    var isDisabled = false
    var isFullWidth = false
    var isLeading = false
    var isEmphasised = false
    var isDestructive = false
    var isCompact = false

    private var tint: Color {
        if isDestructive { return .red }
        return isEmphasised ? JarvisPalette.shared.primaryColor : JarvisControlMetrics.controlInk
    }

    var body: some View {
        HStack(spacing: 8) {
            if isBusy {
                JarvisLoadingView(size: .inline).accessibilityHidden(true)
            } else if let leading {
                leading
            } else if let systemImage {
                Image(systemName: systemImage).accessibilityHidden(true)
            }
            if let subtitle {
                VStack(alignment: .leading, spacing: 0) {
                    Text(title).font(.subheadline.weight(.semibold)).lineLimit(1)
                    Text(subtitle).font(.caption).foregroundStyle(JarvisTextTone.secondary.style).lineLimit(1)
                }
            } else {
                Text(title).font(isCompact ? .footnote.weight(.semibold) : .body.weight(.semibold)).lineLimit(1)
            }
            if isLeading { Spacer(minLength: 0) }
            if let trailingSystemImage {
                Image(systemName: trailingSystemImage)
                    .font(.caption.weight(.semibold))
                    .accessibilityHidden(true)
            }
        }
        .foregroundStyle(tint.opacity(isDisabled ? 0.4 : 1))
        .padding(.horizontal, isCompact ? 10 : JarvisControlMetrics.labelledHorizontalPadding)
        .padding(.vertical, isCompact ? 4 : JarvisControlMetrics.labelledVerticalPadding)
        .frame(
            maxWidth: isFullWidth ? .infinity : nil,
            minHeight: isCompact ? 28 : JarvisDesignTokens.chatMinimumTapTarget,
            alignment: isLeading ? .leading : .center
        )
        .contentShape(Capsule())
    }
}

/// The one labelled button: text with an optional icon on Apple glass, and secondary-accent text.
/// `isEmphasised` colours the text with the primary accent (never a fill); `subtitle` adds a second line and
/// `isLeading` left-aligns a full-width button, for quick-action rows.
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
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            JarvisLabelledContent(
                title: title, subtitle: subtitle, systemImage: systemImage, leading: leading,
                trailingSystemImage: trailingSystemImage, isBusy: isBusy, isDisabled: isDisabled,
                isFullWidth: isFullWidth, isLeading: isLeading, isEmphasised: isEmphasised || isSelected,
                isDestructive: isDestructive, isCompact: isCompact
            )
        }
        .buttonStyle(JarvisSelectionPressStyle(isEnabled: usesSelectionFeedback))
        .jarvisGlassCapsule()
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
                .frame(maxWidth: .infinity, minHeight: JarvisDesignTokens.controlMinimumHeight, alignment: .leading)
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
                .jarvisGlassSurface(cornerRadius: JarvisSwiftUITheme.baseline.radius.surface)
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
    let title: String
    var subtitle: String?
    let systemImage: String
    var identifier: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: systemImage)
                    .font(.system(size: 18, weight: .regular))
                    .foregroundStyle(JarvisPalette.shared.primaryColor)
                    .frame(width: 36, height: 36)
                    .background(JarvisPalette.shared.primaryColor.opacity(0.18), in: Circle())
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.body.weight(.semibold))
                        .foregroundStyle(Color.primary)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                        .fixedSize(horizontal: false, vertical: true)
                    if let subtitle {
                        Text(subtitle)
                            .font(.caption)
                            .foregroundStyle(JarvisTextTone.secondary.style)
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
            .contentShape(RoundedRectangle(cornerRadius: theme.radius.surface, style: .continuous))
        }
        .buttonStyle(.plain)
        .jarvisGlassSurface(cornerRadius: JarvisSwiftUITheme.baseline.radius.surface)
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

/// A joined control has one optical glass surface; the moving selection sits inside it.
/// Separate scrolling choices each carry their own native lens.
private struct JarvisSelectionLens: ViewModifier {
    let namespace: Namespace.ID
    let isSelected: Bool
    let isSeparate: Bool

    func body(content: Content) -> some View {
        if isSelected {
            if !isSeparate {
                content.background {
                    Capsule()
                        .fill((JarvisSurfacePalette.shared.color("selected") ?? Color.primary).opacity(JarvisControlMetrics.segmentedSelectionOpacity))
                        .matchedGeometryEffect(id: "selected", in: namespace)
                }
            } else {
                content.modifier(JarvisGlassBackground(
                    tint: (JarvisSurfacePalette.shared.color("selected") ?? Color.primary).opacity(JarvisControlMetrics.segmentedSelectionOpacity),
                    isInteractive: true))
            }
        } else if isSeparate {
            content.jarvisGlassCapsule()
        } else {
            content
        }
    }
}

/// Shared anatomy and motion for equal-width segments, compact ranges and scrolling tabs.
private struct JarvisSelectionRow<Tag: Hashable>: View {
    enum Layout { case segments, period, scrolling }
    @Namespace private var namespace
    let title: String
    let identifierPrefix: String
    let items: [JarvisTabItem<Tag>]
    @Binding var selection: Tag
    let layout: Layout

    private var font: Font {
        switch layout {
        case .segments: .subheadline
        case .period: .caption
        case .scrolling: .body
        }
    }

    var body: some View {
        let animation = Animation.spring(duration: JarvisControlMetrics.selectionResponseDuration,
                                         bounce: JarvisControlMetrics.selectionBounce)
        // A glass container composites detached lenses above its children and can
        // refract their labels. Keep the material behind the entire button row.
        Group {
            if layout == .scrolling {
                choices
            } else if layout == .period {
                choices.background {
                    Color.clear.jarvisGlassCapsule()
                        .padding(.vertical, JarvisControlMetrics.segmentedSelectionInset)
                        .allowsHitTesting(false)
                }
            } else {
                choices.jarvisGlassCapsule()
            }
        }
        .jarvisAnimation(animation, value: selection)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(title)
    }

    private var choices: some View {
        HStack(spacing: layout == .scrolling ? 8 : 0) {
            ForEach(Array(items.enumerated()), id: \.element.tag) { index, item in
                Button { selection = item.tag } label: {
                    Text(item.title)
                        .font(font.weight(selection == item.tag ? .semibold : .regular))
                        .foregroundStyle(selection == item.tag ? JarvisPalette.shared.primaryColor : Color.secondary)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                        .padding(.horizontal, layout == .period
                                   ? JarvisControlMetrics.periodSelectorHorizontalInset
                                   : JarvisControlMetrics.labelledHorizontalPadding)
                        .padding(.vertical, layout == .period ? JarvisControlMetrics.segmentedSelectionInset : JarvisControlMetrics.labelledVerticalPadding)
                        .frame(
                            minWidth: JarvisDesignTokens.controlMinimumHeight,
                            maxWidth: layout == .segments ? .infinity : nil,
                            minHeight: layout == .period ? JarvisControlMetrics.periodLensMinimumHeight : JarvisDesignTokens.controlMinimumHeight
                        )
                        .modifier(JarvisSelectionLens(namespace: namespace,
                                                      isSelected: selection == item.tag,
                                                      isSeparate: layout == .scrolling))
                        .padding(.vertical, layout == .period ? JarvisControlMetrics.periodLensVerticalMargin : 0)
                        .contentShape(Rectangle())
                }
                .buttonStyle(JarvisSelectionPressStyle())
                .accessibilityAddTraits(selection == item.tag ? .isSelected : [])
                .accessibilityIdentifier(item.identifier ?? "\(identifierPrefix).\(index)")
            }
        }
        .padding(.horizontal, layout == .scrolling ? 0 : JarvisControlMetrics.segmentedSelectionInset)
        .padding(.vertical, layout == .segments ? JarvisControlMetrics.segmentedSelectionInset : 0)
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

/// The one search field for every page: a 48 pt glass capsule with a magnifier and a clear button. The text field
/// carries `identifier` and the clear button `identifier.clear`.
struct JarvisSearchField: View {
    let placeholder: String
    @Binding var text: String
    let identifier: String
    let clearTitle: String
    var accessibilityTitle: String?

    var body: some View {
        HStack(spacing: JarvisDesignTokens.notesInlineSpacing) {
            JarvisIcon(.magnifyingGlass)
                .foregroundStyle(JarvisTextTone.secondary.style)
                .accessibilityHidden(true)
            TextField(placeholder, text: $text)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.search)
                .accessibilityLabel(accessibilityTitle ?? placeholder)
                .accessibilityIdentifier(identifier)
            if !text.isEmpty {
                // Part of the field, not a second glass control: a bare glyph in a 44 pt target at the trailing edge.
                Button { text = "" } label: {
                    JarvisIcon(.xmarkCircleFill)
                        .font(.system(size: JarvisDesignTokens.iconButtonGlyphSize))
                        .foregroundStyle(JarvisTextTone.secondary.style)
                        .frame(width: JarvisDesignTokens.chatMinimumTapTarget, height: JarvisDesignTokens.chatMinimumTapTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(clearTitle)
                .accessibilityIdentifier("\(identifier).clear")
            }
        }
        .padding(.leading, JarvisControlMetrics.labelledHorizontalPadding)
        .padding(.trailing, text.isEmpty ? JarvisControlMetrics.labelledHorizontalPadding : 0)
        .frame(minHeight: JarvisDesignTokens.iconButtonDiameter)
        .frame(maxWidth: .infinity)
        .jarvisGlassSurface(tint: JarvisSurfacePalette.shared.color("field")?.opacity(0.35))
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
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(JarvisPalette.shared.primaryColor)
                .frame(minWidth: JarvisDesignTokens.controlMinimumHeight, minHeight: JarvisDesignTokens.controlMinimumHeight)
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
            .font(.caption.weight(.semibold))
            .foregroundStyle(JarvisPalette.shared.secondaryColor)
            .lineLimit(1)
            .padding(.horizontal, theme.spacing.listRowVertical)
            .frame(minHeight: 28)
            .jarvisGlassSurface()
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
        .jarvisGlassCapsule()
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
                    .frame(width: JarvisDesignTokens.voiceControlDiameter, height: JarvisDesignTokens.voiceControlDiameter)
            } else {
                Circle()
                    .stroke(.white, lineWidth: JarvisControlMetrics.voiceOrbStrokeWidth * 2)
                    .frame(width: JarvisDesignTokens.voiceControlDiameter, height: JarvisDesignTokens.voiceControlDiameter)
                    .overlay(Circle().fill(.white).padding(JarvisDesignTokens.voiceStatusSpacing / 2))
            }
        }
        .buttonStyle(.plain)
        .disabled(isBusy || isDisabled)
        .accessibilityLabel(title)
        .accessibilityIdentifier(identifier)
    }
}

/// Icon, short text or progress view with a 44 pt target and an optional count badge.
private struct JarvisControlGlyph: View {
    @Environment(\.jarvisTheme) private var theme
    var systemImage: String?
    var text: String?
    let badge: Int
    let isBusy: Bool
    let isDisabled: Bool
    let isSelected: Bool
    var tint: Color?

    private var color: Color {
        (tint ?? (isSelected ? JarvisPalette.shared.primaryColor : JarvisControlMetrics.controlInk))
            .opacity(isDisabled ? 0.4 : 1)
    }

    var body: some View {
        Group {
            if isBusy {
                JarvisLoadingView(size: .inline)
            } else if let text {
                Text(text)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(color)
            } else if let systemImage {
                Image(systemName: systemImage)
                    .symbolVariant(badge > 0 ? .fill : .none)
                    .font(.system(size: JarvisDesignTokens.iconButtonGlyphSize, weight: .regular))
                    .foregroundStyle(color)
            }
        }
        .frame(width: JarvisDesignTokens.iconButtonDiameter, height: JarvisDesignTokens.iconButtonDiameter)
        .overlay(alignment: .topTrailing) {
            if badge > 0 {
                Text(badge > 99 ? "99+" : "\(badge)")
                    .font(.system(size: 10, weight: .bold))
                    .monospacedDigit()
                    .foregroundStyle(JarvisPalette.shared.onPrimaryColor)
                    .padding(.horizontal, theme.spacing.xSmall)
                    .frame(minWidth: 18, minHeight: 16)
                    .background(JarvisPalette.shared.primaryColor, in: Capsule())
                    .offset(x: -2, y: 2)
                    .accessibilityHidden(true)
            }
        }
        .contentShape(Circle())
    }
}

private extension View {
    /// Standard icons and menus share one circle; compact photo controls already contain their smaller glass.
    /// In a toolbar the item must also hide the system container (`sharedBackgroundVisibility(.hidden)`), or the
    /// system draws a second glass around this one.
    @ViewBuilder
    func jarvisControlChrome(showsBackground: Bool = true) -> some View {
        if !showsBackground {
            buttonStyle(.plain)
        } else {
            buttonStyle(.plain)
                .frame(width: JarvisDesignTokens.iconButtonDiameter, height: JarvisDesignTokens.iconButtonDiameter)
                .jarvisGlassCircle()
        }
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
                    width: JarvisDesignTokens.chatMinimumTapTarget,
                    height: JarvisDesignTokens.chatMinimumTapTarget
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
    var iconSize = JarvisDesignTokens.chatComposerIconSize
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            JarvisComposerGlyph(systemImage: systemImage, isBusy: isBusy, iconSize: iconSize)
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
                systemImage: systemImage, isBusy: false, iconSize: JarvisDesignTokens.chatComposerIconSize
            )
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .tint(JarvisPalette.shared.primaryColor)
        .menuOrder(.fixed)
        .disabled(isDisabled)
        .accessibilityLabel(title)
        .accessibilityHint(hint)
        .accessibilityIdentifier(identifier)
    }
}

private struct JarvisComposerGlyph: View {
    let systemImage: String
    let isBusy: Bool
    let iconSize: CGFloat

    var body: some View {
        Group {
            if isBusy {
                JarvisLoadingView(size: .inline)
            } else {
                Image(systemName: systemImage)
                    .font(.system(size: iconSize, weight: .regular))
                    .foregroundStyle(JarvisPalette.shared.primaryColor)
            }
        }
        .frame(
            width: JarvisDesignTokens.chatMinimumTapTarget,
            height: JarvisDesignTokens.chatMinimumTapTarget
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
        .frame(height: JarvisDesignTokens.chatMinimumTapTarget)
        .jarvisAnimation(.linear(duration: 0.05), value: levels)
        .accessibilityHidden(true)
    }
}
